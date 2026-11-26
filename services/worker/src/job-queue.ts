import { randomUUID } from 'node:crypto';
import {
  ApprovalPolicyError,
  ConcurrencyConflictError,
  IdempotencyConflictError,
  InvalidStateTransitionError,
  PaymentIntentNotFoundError,
  ReconciliationRequiredError,
  SignerBoundaryError,
  UnsupportedAssetError,
  ValidationError,
  WalletNotFoundError,
  WorkerLeaseLostError,
  assertValidPaymentTransition,
  computeRequestDigest,
  type PaymentIntent,
  type WorkerJob,
  type WorkerJobStatus,
  type WorkerJobType,
} from '@stp/contracts';
import {
  mapPaymentIntentRow,
  rowInt,
  rowIsoTimestamp,
  type DatabaseClient,
  type DatabaseTransaction,
  type QueryExecutor,
} from '@stp/treasury';

interface WorkerJobRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  job_type: WorkerJobType;
  payment_intent_id: string;
  dedupe_key: string;
  payload: unknown;
  status: WorkerJobStatus;
  attempt_count: unknown;
  max_attempts: unknown;
  poll_count: unknown;
  lease_epoch: unknown;
  claimed_by: string | null;
  claimed_at: unknown;
  lease_expires_at: unknown;
  run_after: unknown;
  last_error_code: string | null;
  last_error_message: string | null;
  completed_at: unknown;
  dead_lettered_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

function parseJsonPayload(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    return JSON.parse(raw) as Record<string, unknown>;
  }
  return (raw ?? {}) as Record<string, unknown>;
}

export function mapWorkerJobRow(row: WorkerJobRow): WorkerJob {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    jobType: row.job_type,
    paymentIntentId: row.payment_intent_id,
    dedupeKey: row.dedupe_key,
    payload: parseJsonPayload(row.payload),
    status: row.status,
    attemptCount: rowInt(row.attempt_count, 'attempt_count'),
    maxAttempts: rowInt(row.max_attempts, 'max_attempts'),
    pollCount: rowInt(row.poll_count, 'poll_count'),
    leaseEpoch: rowInt(row.lease_epoch ?? 0, 'lease_epoch'),
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at !== null ? rowIsoTimestamp(row.claimed_at, 'claimed_at') : null,
    leaseExpiresAt:
      row.lease_expires_at !== null ? rowIsoTimestamp(row.lease_expires_at, 'lease_expires_at') : null,
    runAfter: rowIsoTimestamp(row.run_after, 'run_after'),
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    completedAt: row.completed_at !== null ? rowIsoTimestamp(row.completed_at, 'completed_at') : null,
    deadLetteredAt:
      row.dead_lettered_at !== null ? rowIsoTimestamp(row.dead_lettered_at, 'dead_lettered_at') : null,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
    updatedAt: rowIsoTimestamp(row.updated_at, 'updated_at'),
  };
}

function isNonRetryableError(err: unknown): boolean {
  return (
    err instanceof ApprovalPolicyError ||
    err instanceof PaymentIntentNotFoundError ||
    err instanceof InvalidStateTransitionError ||
    err instanceof ValidationError ||
    err instanceof WalletNotFoundError ||
    err instanceof UnsupportedAssetError ||
    err instanceof SignerBoundaryError ||
    err instanceof ReconciliationRequiredError ||
    err instanceof WorkerLeaseLostError
  );
}

function extractErrorDetails(err: unknown): { code: string; message: string } {
  if (err instanceof Error) {
    const code = 'code' in err && typeof err.code === 'string' ? err.code : err.name;
    return {
      code,
      message: err.message.slice(0, 1000),
    };
  }
  return {
    code: 'UNKNOWN_ERROR',
    message: String(err).slice(0, 1000),
  };
}

export class WorkerJobQueue {
  constructor(
    private readonly db: DatabaseClient,
    private readonly nowFn?: () => Date,
  ) {}

  private async resolveTimestamps(
    exec: QueryExecutor,
    offsetMs = 0,
  ): Promise<{ nowIso: string; futureIso: string }> {
    if (this.nowFn) {
      const now = this.nowFn();
      return {
        nowIso: now.toISOString(),
        futureIso: new Date(now.getTime() + offsetMs).toISOString(),
      };
    }

    const res = await exec.query<{ now_ts: unknown; future_ts: unknown }>(
      `SELECT clock_timestamp() AS now_ts,
              (clock_timestamp() + ($1::bigint * interval '1 millisecond')) AS future_ts`,
      [Math.trunc(offsetMs)],
    );
    const row = res.rows[0]!;
    return {
      nowIso: rowIsoTimestamp(row.now_ts, 'now_ts'),
      futureIso: rowIsoTimestamp(row.future_ts, 'future_ts'),
    };
  }

  public async enqueueSubmission(params: {
    tenantId: string;
    paymentIntentId: string;
    expectedVersion?: number;
    idempotencyKey: string;
    requestedBy: string;
    maxAttempts?: number;
  }): Promise<{
    intent: PaymentIntent;
    job: WorkerJob;
    queued: boolean;
    replayed: boolean;
  }> {
    const maxAttempts = params.maxAttempts ?? 3;
    const scope = `queue_submit_payment_intent:${params.paymentIntentId}`;
    const requestDigest = computeRequestDigest({
      tenantId: params.tenantId,
      paymentIntentId: params.paymentIntentId,
      expectedVersion: params.expectedVersion ?? null,
    });

    let expiredError: ApprovalPolicyError | null = null;

    const result = await this.db.transaction(async (tx) => {
      const candidateJobId = `job_${randomUUID()}`;
      const idemInsert = await tx.query<{ resource_id: string }>(
        `INSERT INTO idempotency_keys (tenant_id, scope, idempotency_key, request_digest, resource_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, scope, idempotency_key) DO NOTHING
         RETURNING resource_id`,
        [params.tenantId, scope, params.idempotencyKey, requestDigest, candidateJobId],
      );

      if (idemInsert.rowCount === 0) {
        const existingIdem = await tx.query<{ request_digest: string; resource_id: string }>(
          `SELECT request_digest, resource_id FROM idempotency_keys
           WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3
           FOR UPDATE`,
          [params.tenantId, scope, params.idempotencyKey],
        );
        const idemRow = existingIdem.rows[0];
        if (!idemRow) {
          throw new Error('Idempotency key conflict resolution failed for submission enqueue');
        }
        if (idemRow.request_digest !== requestDigest) {
          throw new IdempotencyConflictError(
            `Idempotency key '${params.idempotencyKey}' cannot be reused with a different submit payload`,
            { idempotencyKey: params.idempotencyKey },
          );
        }

        const intentRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, params.paymentIntentId],
        );
        if (!intentRes.rows[0]) {
          throw new PaymentIntentNotFoundError(`PaymentIntent ${params.paymentIntentId} not found`);
        }
        const jobRes = await tx.query<WorkerJobRow>(
          `SELECT * FROM worker_jobs WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, idemRow.resource_id],
        );
        if (!jobRes.rows[0]) {
          throw new Error(`Queued job ${idemRow.resource_id} missing for idempotent replay`);
        }
        return {
          intent: mapPaymentIntentRow(intentRes.rows[0] as never),
          job: mapWorkerJobRow(jobRes.rows[0]),
          queued: false,
          replayed: true,
        };
      }

      const intentRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [params.tenantId, params.paymentIntentId],
      );
      if (!intentRes.rows[0]) {
        throw new PaymentIntentNotFoundError(`PaymentIntent ${params.paymentIntentId} not found`, {
          tenantId: params.tenantId,
          paymentIntentId: params.paymentIntentId,
        });
      }
      const intent = mapPaymentIntentRow(intentRes.rows[0] as never);

      if (params.expectedVersion !== undefined && intent.version !== params.expectedVersion) {
        throw new ConcurrencyConflictError(
          `Version mismatch on submit enqueue: expected ${params.expectedVersion}, actual ${intent.version}`,
          { expectedVersion: params.expectedVersion, actualVersion: intent.version },
        );
      }

      if (
        intent.status === 'signing' ||
        intent.status === 'signed' ||
        intent.status === 'submitted' ||
        intent.status === 'included' ||
        intent.status === 'finalized'
      ) {
        const existingJobs = await tx.query<WorkerJobRow>(
          `SELECT * FROM worker_jobs
           WHERE tenant_id = $1 AND payment_intent_id = $2 AND job_type = 'submit_payment_intent'
           ORDER BY created_at DESC LIMIT 1`,
          [intent.tenantId, intent.id],
        );
        if (!existingJobs.rows[0]) {
          throw new InvalidStateTransitionError(
            `PaymentIntent ${intent.id} is already in status '${intent.status}' without an active submission job`,
          );
        }
        const existingJob = mapWorkerJobRow(existingJobs.rows[0]);
        await tx.query(
          `UPDATE idempotency_keys SET resource_id = $1
           WHERE tenant_id = $2 AND scope = $3 AND idempotency_key = $4`,
          [existingJob.id, params.tenantId, scope, params.idempotencyKey],
        );
        return {
          intent,
          job: existingJob,
          queued: false,
          replayed: true,
        };
      }

      if (intent.status === 'unknown') {
        throw new ReconciliationRequiredError(
          `PaymentIntent ${intent.id} is in 'unknown' state from an uncertain broadcast; reconcile before re-queueing`,
          { paymentIntentId: intent.id },
        );
      }

      if (intent.status !== 'approved' && intent.status !== 'reorged') {
        assertValidPaymentTransition(intent.status, 'signing');
      }

      const { nowIso } = await this.resolveTimestamps(tx);

      if (new Date(nowIso).getTime() >= new Date(intent.expiresAt).getTime()) {
        assertValidPaymentTransition(intent.status, 'expired');
        await tx.query(
          `UPDATE payment_intents
           SET status = 'expired', version = version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2`,
          [intent.tenantId, intent.id],
        );
        await this.appendOutbox(tx, intent.tenantId, 'payment_intent', intent.id, 'payment_intent.expired', {
          paymentIntentId: intent.id,
        });
        expiredError = new ApprovalPolicyError(`PaymentIntent ${intent.id} expired before queued submission`, {
          paymentIntentId: intent.id,
          expiresAt: intent.expiresAt,
        });
        return {
          intent,
          job: null as unknown as WorkerJob,
          queued: false,
          replayed: false,
        };
      }

      if (!intent.approvedDigest || intent.approvedDigest !== intent.payloadDigest) {
        throw new ApprovalPolicyError(`PaymentIntent ${intent.id} lacks a matching approval digest`, {
          paymentIntentId: intent.id,
        });
      }

      const dedupeKey = `submit:${intent.id}`;
      const jobPayload = {
        paymentIntentId: intent.id,
        requestedBy: params.requestedBy,
        expectedPayloadDigest: intent.payloadDigest,
      };

      const jobInsert = await tx.query<WorkerJobRow>(
        `INSERT INTO worker_jobs (
          id, tenant_id, job_type, payment_intent_id, dedupe_key, payload,
          status, attempt_count, max_attempts, poll_count, lease_epoch, run_after
        ) VALUES ($1, $2, 'submit_payment_intent', $3, $4, $5::jsonb, 'pending', 0, $6, 0, 0, $7)
        ON CONFLICT (tenant_id, dedupe_key) WHERE status IN ('pending', 'claimed') DO NOTHING
        RETURNING *`,
        [
          candidateJobId,
          intent.tenantId,
          intent.id,
          dedupeKey,
          JSON.stringify(jobPayload),
          maxAttempts,
          nowIso,
        ],
      );

      if (jobInsert.rowCount === 0) {
        const activeRes = await tx.query<WorkerJobRow>(
          `SELECT * FROM worker_jobs
           WHERE tenant_id = $1 AND dedupe_key = $2 AND status IN ('pending', 'claimed')
           LIMIT 1`,
          [intent.tenantId, dedupeKey],
        );
        if (!activeRes.rows[0]) {
          throw new Error('Active submission job disappeared during deduplication');
        }
        const activeJob = mapWorkerJobRow(activeRes.rows[0]);
        await tx.query(
          `UPDATE idempotency_keys SET resource_id = $1
           WHERE tenant_id = $2 AND scope = $3 AND idempotency_key = $4`,
          [activeJob.id, params.tenantId, scope, params.idempotencyKey],
        );
        return {
          intent,
          job: activeJob,
          queued: false,
          replayed: true,
        };
      }

      const createdJob = mapWorkerJobRow(jobInsert.rows[0]!);
      await this.appendOutbox(
        tx,
        intent.tenantId,
        'payment_intent',
        intent.id,
        'payment_intent.submission_queued',
        {
          paymentIntentId: intent.id,
          jobId: createdJob.id,
          requestedBy: params.requestedBy,
        },
      );

      return {
        intent,
        job: createdJob,
        queued: true,
        replayed: false,
      };
    });

    if (expiredError) {
      throw expiredError;
    }

    return result;
  }

  public async claimNextJob(params: {
    workerId: string;
    leaseDurationMs: number;
  }): Promise<{ job: WorkerJob | null; deadLetteredExpiredCount: number }> {
    return this.db.transaction(async (tx) => {
      const { nowIso, futureIso: leaseExpiresIso } = await this.resolveTimestamps(
        tx,
        params.leaseDurationMs,
      );

      // First transition any expired claimed jobs that already consumed max_attempts to dead_lettered.
      const deadSweep = await tx.query<WorkerJobRow>(
        `UPDATE worker_jobs
         SET status = 'dead_lettered',
             dead_lettered_at = $1,
             last_error_code = COALESCE(last_error_code, 'WORKER_LEASE_EXHAUSTED'),
             last_error_message = COALESCE(last_error_message, 'Worker lease expired after reaching max_attempts'),
             updated_at = $1
         WHERE status = 'claimed'
           AND lease_expires_at <= $1
           AND attempt_count >= max_attempts
         RETURNING *`,
        [nowIso],
      );

      for (const deadRow of deadSweep.rows) {
        await this.appendOutbox(
          tx,
          deadRow.tenant_id,
          'worker_job',
          deadRow.id,
          'worker_job.dead_lettered',
          {
            jobId: deadRow.id,
            jobType: deadRow.job_type,
            paymentIntentId: deadRow.payment_intent_id,
            attemptCount: deadRow.attempt_count,
            errorCode: deadRow.last_error_code,
          },
        );
      }

      // Claim next eligible pending job or reclaim expired-lease crashed job using SKIP LOCKED.
      // lease_epoch increments strictly monotonically on every claim so stale workers are always fenced.
      const claimRes = await tx.query<WorkerJobRow>(
        `WITH candidate AS (
           SELECT id
           FROM worker_jobs
           WHERE (
             (status = 'pending' AND run_after <= $1 AND attempt_count < max_attempts)
             OR (status = 'claimed' AND lease_expires_at <= $1 AND attempt_count < max_attempts)
           )
           ORDER BY
             CASE WHEN status = 'claimed' THEN 0 ELSE 1 END,
             run_after ASC,
             created_at ASC
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         UPDATE worker_jobs w
         SET status = 'claimed',
             claimed_by = $2,
             claimed_at = $1,
             lease_expires_at = $3,
             attempt_count = w.attempt_count + 1,
             lease_epoch = w.lease_epoch + 1,
             updated_at = $1
         FROM candidate
         WHERE w.id = candidate.id
         RETURNING w.*`,
        [nowIso, params.workerId, leaseExpiresIso],
      );

      return {
        job: claimRes.rows[0] ? mapWorkerJobRow(claimRes.rows[0]) : null,
        deadLetteredExpiredCount: deadSweep.rowCount,
      };
    });
  }

  public async renewLease(params: {
    job: WorkerJob;
    leaseDurationMs: number;
  }): Promise<{ renewed: boolean; job: WorkerJob | null }> {
    const { nowIso, futureIso: nextLeaseExpiresIso } = await this.resolveTimestamps(
      this.db,
      params.leaseDurationMs,
    );

    const res = await this.db.query<WorkerJobRow>(
      `UPDATE worker_jobs
       SET lease_expires_at = $1,
           updated_at = $2
       WHERE id = $3
         AND tenant_id = $4
         AND status = 'claimed'
         AND claimed_by = $5
         AND lease_epoch = $6
         AND lease_expires_at > $2
       RETURNING *`,
      [
        nextLeaseExpiresIso,
        nowIso,
        params.job.id,
        params.job.tenantId,
        params.job.claimedBy,
        params.job.leaseEpoch,
      ],
    );

    return {
      renewed: res.rowCount > 0,
      job: res.rows[0] ? mapWorkerJobRow(res.rows[0]) : null,
    };
  }

  public async verifyLeaseOwnership(job: WorkerJob): Promise<boolean> {
    const { nowIso } = await this.resolveTimestamps(this.db);
    const res = await this.db.query<{ id: string }>(
      `SELECT id FROM worker_jobs
       WHERE id = $1
         AND tenant_id = $2
         AND status = 'claimed'
         AND claimed_by = $3
         AND lease_epoch = $4
         AND lease_expires_at > $5`,
      [job.id, job.tenantId, job.claimedBy, job.leaseEpoch, nowIso],
    );
    return res.rows.length > 0;
  }

  public async completeSubmissionAndEnqueueReconcile(params: {
    job: WorkerJob;
    scheduleReconcile: boolean;
    reconcileDelayMs?: number;
  }): Promise<{ completed: boolean; reconcileJob: WorkerJob | null }> {
    return this.db.transaction(async (tx) => {
      const { nowIso, futureIso: runAfterIso } = await this.resolveTimestamps(
        tx,
        params.reconcileDelayMs ?? 0,
      );

      const doneRes = await tx.query<WorkerJobRow>(
        `UPDATE worker_jobs
         SET status = 'completed',
             completed_at = $1,
             updated_at = $1
         WHERE id = $2
           AND tenant_id = $3
           AND status = 'claimed'
           AND claimed_by = $4
           AND lease_epoch = $5
           AND lease_expires_at > $1
         RETURNING *`,
        [nowIso, params.job.id, params.job.tenantId, params.job.claimedBy, params.job.leaseEpoch],
      );

      if (doneRes.rowCount === 0) {
        return { completed: false, reconcileJob: null };
      }

      await this.appendOutbox(
        tx,
        params.job.tenantId,
        'worker_job',
        params.job.id,
        'worker_job.completed',
        {
          jobId: params.job.id,
          jobType: params.job.jobType,
          paymentIntentId: params.job.paymentIntentId,
        },
      );

      if (!params.scheduleReconcile) {
        return { completed: true, reconcileJob: null };
      }

      const recId = `job_${randomUUID()}`;
      const recDedupeKey = `reconcile:${params.job.paymentIntentId}`;
      const recInsert = await tx.query<WorkerJobRow>(
        `INSERT INTO worker_jobs (
          id, tenant_id, job_type, payment_intent_id, dedupe_key, payload,
          status, attempt_count, max_attempts, poll_count, lease_epoch, run_after
        ) VALUES ($1, $2, 'reconcile_payment_intent', $3, $4, $5::jsonb, 'pending', 0, $6, 0, 0, $7)
        ON CONFLICT (tenant_id, dedupe_key) WHERE status IN ('pending', 'claimed') DO NOTHING
        RETURNING *`,
        [
          recId,
          params.job.tenantId,
          params.job.paymentIntentId,
          recDedupeKey,
          JSON.stringify({ paymentIntentId: params.job.paymentIntentId }),
          params.job.maxAttempts,
          runAfterIso,
        ],
      );

      let reconcileJob: WorkerJob | null = recInsert.rows[0] ? mapWorkerJobRow(recInsert.rows[0]) : null;
      if (!reconcileJob) {
        const existing = await tx.query<WorkerJobRow>(
          `SELECT * FROM worker_jobs
           WHERE tenant_id = $1 AND dedupe_key = $2 AND status IN ('pending', 'claimed')
           LIMIT 1`,
          [params.job.tenantId, recDedupeKey],
        );
        reconcileJob = existing.rows[0] ? mapWorkerJobRow(existing.rows[0]) : null;
      }

      return { completed: true, reconcileJob };
    });
  }

  public async rescheduleReconcilePoll(params: {
    job: WorkerJob;
    delayMs: number;
  }): Promise<{ rescheduled: boolean; job: WorkerJob | null }> {
    const { nowIso, futureIso: nextRunIso } = await this.resolveTimestamps(this.db, params.delayMs);

    // Healthy polling for confirmation/mempool progression does NOT consume failure retry attempts:
    // claimNextJob incremented attempt_count on claim (to bound crashes), so releasing cleanly
    // restores attempt_count while incrementing poll_count and preserving monotonic lease_epoch.
    const res = await this.db.query<WorkerJobRow>(
      `UPDATE worker_jobs
       SET status = 'pending',
           claimed_by = NULL,
           claimed_at = NULL,
           lease_expires_at = NULL,
           attempt_count = GREATEST(0, attempt_count - 1),
           poll_count = poll_count + 1,
           run_after = $1,
           updated_at = $2
       WHERE id = $3
         AND tenant_id = $4
         AND status = 'claimed'
         AND claimed_by = $5
         AND lease_epoch = $6
         AND lease_expires_at > $2
       RETURNING *`,
      [
        nextRunIso,
        nowIso,
        params.job.id,
        params.job.tenantId,
        params.job.claimedBy,
        params.job.leaseEpoch,
      ],
    );

    return {
      rescheduled: res.rowCount > 0,
      job: res.rows[0] ? mapWorkerJobRow(res.rows[0]) : null,
    };
  }

  public async completeJob(job: WorkerJob): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const { nowIso } = await this.resolveTimestamps(tx);
      const res = await tx.query<WorkerJobRow>(
        `UPDATE worker_jobs
         SET status = 'completed',
             completed_at = $1,
             updated_at = $1
         WHERE id = $2
           AND tenant_id = $3
           AND status = 'claimed'
           AND claimed_by = $4
           AND lease_epoch = $5
           AND lease_expires_at > $1
         RETURNING *`,
        [nowIso, job.id, job.tenantId, job.claimedBy, job.leaseEpoch],
      );
      if (res.rowCount === 0) {
        return false;
      }
      await this.appendOutbox(tx, job.tenantId, 'worker_job', job.id, 'worker_job.completed', {
        jobId: job.id,
        jobType: job.jobType,
        paymentIntentId: job.paymentIntentId,
      });
      return true;
    });
  }

  public async failOrRetryJob(params: {
    job: WorkerJob;
    error: unknown;
    baseRetryDelayMs: number;
  }): Promise<{ outcome: 'retried' | 'dead_lettered' | 'fenced'; job: WorkerJob | null }> {
    const { code, message } = extractErrorDetails(params.error);
    const canRetry = !isNonRetryableError(params.error) && params.job.attemptCount < params.job.maxAttempts;
    const delayMs = params.baseRetryDelayMs * 2 ** Math.max(0, params.job.attemptCount - 1);

    return this.db.transaction(async (tx) => {
      const { nowIso, futureIso: runAfterIso } = await this.resolveTimestamps(tx, delayMs);

      if (canRetry) {
        const res = await tx.query<WorkerJobRow>(
          `UPDATE worker_jobs
           SET status = 'pending',
               claimed_by = NULL,
               claimed_at = NULL,
               lease_expires_at = NULL,
               run_after = $1,
               last_error_code = $2,
               last_error_message = $3,
               updated_at = $4
           WHERE id = $5
             AND tenant_id = $6
             AND status = 'claimed'
             AND claimed_by = $7
             AND lease_epoch = $8
             AND lease_expires_at > $4
           RETURNING *`,
          [
            runAfterIso,
            code,
            message,
            nowIso,
            params.job.id,
            params.job.tenantId,
            params.job.claimedBy,
            params.job.leaseEpoch,
          ],
        );
        if (res.rowCount === 0) {
          return { outcome: 'fenced', job: null };
        }
        return { outcome: 'retried', job: mapWorkerJobRow(res.rows[0]!) };
      }

      const deadRes = await tx.query<WorkerJobRow>(
        `UPDATE worker_jobs
         SET status = 'dead_lettered',
             dead_lettered_at = $1,
             last_error_code = $2,
             last_error_message = $3,
             updated_at = $1
         WHERE id = $4
           AND tenant_id = $5
           AND status = 'claimed'
           AND claimed_by = $6
           AND lease_epoch = $7
           AND lease_expires_at > $1
         RETURNING *`,
        [
          nowIso,
          code,
          message,
          params.job.id,
          params.job.tenantId,
          params.job.claimedBy,
          params.job.leaseEpoch,
        ],
      );
      if (deadRes.rowCount === 0) {
        return { outcome: 'fenced', job: null };
      }

      await this.appendOutbox(
        tx,
        params.job.tenantId,
        'worker_job',
        params.job.id,
        'worker_job.dead_lettered',
        {
          jobId: params.job.id,
          jobType: params.job.jobType,
          paymentIntentId: params.job.paymentIntentId,
          attemptCount: params.job.attemptCount,
          errorCode: code,
          errorMessage: message,
        },
      );

      return { outcome: 'dead_lettered', job: mapWorkerJobRow(deadRes.rows[0]!) };
    });
  }

  public async getJobById(
    tenantId: string,
    jobId: string,
    exec: QueryExecutor = this.db,
  ): Promise<WorkerJob | null> {
    const res = await exec.query<WorkerJobRow>(
      `SELECT * FROM worker_jobs WHERE tenant_id = $1 AND id = $2`,
      [tenantId, jobId],
    );
    return res.rows[0] ? mapWorkerJobRow(res.rows[0]) : null;
  }

  public async listJobsForIntent(
    tenantId: string,
    paymentIntentId: string,
    exec: QueryExecutor = this.db,
  ): Promise<WorkerJob[]> {
    const res = await exec.query<WorkerJobRow>(
      `SELECT * FROM worker_jobs
       WHERE tenant_id = $1 AND payment_intent_id = $2
       ORDER BY created_at ASC`,
      [tenantId, paymentIntentId],
    );
    return res.rows.map(mapWorkerJobRow);
  }

  private async appendOutbox(
    tx: DatabaseTransaction,
    tenantId: string,
    aggregateType: string,
    aggregateId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [`evt_${randomUUID()}`, tenantId, aggregateType, aggregateId, eventType, JSON.stringify(payload)],
    );
  }
}
