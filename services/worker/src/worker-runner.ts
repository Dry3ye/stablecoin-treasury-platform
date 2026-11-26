import { randomUUID } from 'node:crypto';
import type { WorkerJob } from '@stp/contracts';
import type {
  BroadcastRecoveryService,
  PaymentBroadcaster,
  PaymentIntentService,
} from '@stp/treasury';
import type { WorkerJobQueue } from './job-queue.js';

/**
 * Thrown by crash-injection hooks to simulate an abrupt worker process kill
 * without executing cleanup/retry handlers, leaving the job lease claimed until expiration.
 */
export class SimulatedWorkerTerminationError extends Error {
  constructor(stage: string) {
    super(`Simulated abrupt worker termination at stage: ${stage}`);
    this.name = 'SimulatedWorkerTerminationError';
  }
}

export interface TreasuryWorkerOptions {
  readonly workerId?: string;
  readonly queue: WorkerJobQueue;
  readonly paymentService: PaymentIntentService;
  readonly broadcaster: PaymentBroadcaster;
  readonly recovery: BroadcastRecoveryService;
  readonly leaseDurationMs?: number;
  readonly pollIntervalMs?: number;
  readonly reconcilePollDelayMs?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxReconcilePolls?: number;
  readonly beforeExecuteJobHook?: (ctx: { workerId: string; job: WorkerJob }) => Promise<void>;
  readonly beforeCompleteSubmissionHook?: (ctx: {
    workerId: string;
    job: WorkerJob;
    paymentIntentId: string;
  }) => Promise<void>;
  readonly onJobProcessed?: (event: {
    workerId: string;
    job: WorkerJob;
    outcome: string;
  }) => void;
  readonly onError?: (err: unknown) => void;
}

export interface ProcessTickResult {
  readonly claimed: boolean;
  readonly job: WorkerJob | null;
  readonly outcome:
    | 'idle'
    | 'submission_completed'
    | 'reconcile_terminal'
    | 'reconcile_rescheduled'
    | 'fenced'
    | 'retried'
    | 'dead_lettered';
}

export class TreasuryWorker {
  public readonly workerId: string;
  private readonly queue: WorkerJobQueue;
  private readonly paymentService: PaymentIntentService;
  private readonly broadcaster: PaymentBroadcaster;
  private readonly recovery: BroadcastRecoveryService;
  private readonly leaseDurationMs: number;
  private readonly pollIntervalMs: number;
  private readonly reconcilePollDelayMs: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxReconcilePolls: number;
  private readonly beforeExecuteJobHook?: TreasuryWorkerOptions['beforeExecuteJobHook'];
  private readonly beforeCompleteSubmissionHook?: TreasuryWorkerOptions['beforeCompleteSubmissionHook'];
  private readonly onJobProcessed?: TreasuryWorkerOptions['onJobProcessed'];
  private readonly onError?: TreasuryWorkerOptions['onError'];

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private stopResolver: (() => void) | null = null;

  constructor(options: TreasuryWorkerOptions) {
    this.workerId = options.workerId ?? `wrk_${randomUUID()}`;
    this.queue = options.queue;
    this.paymentService = options.paymentService;
    this.broadcaster = options.broadcaster;
    this.recovery = options.recovery;
    this.leaseDurationMs = options.leaseDurationMs ?? 30_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
    this.reconcilePollDelayMs = options.reconcilePollDelayMs ?? 25;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 25;
    this.maxReconcilePolls = options.maxReconcilePolls ?? 100;
    this.beforeExecuteJobHook = options.beforeExecuteJobHook;
    this.beforeCompleteSubmissionHook = options.beforeCompleteSubmissionHook;
    this.onJobProcessed = options.onJobProcessed;
    this.onError = options.onError;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loopPromise = this.runLoop();
  }

  public async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    if (this.stopResolver) {
      this.stopResolver();
      this.stopResolver = null;
    }
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }

  public async processOnce(): Promise<ProcessTickResult> {
    const { job } = await this.queue.claimNextJob({
      workerId: this.workerId,
      leaseDurationMs: this.leaseDurationMs,
    });

    if (!job) {
      return { claimed: false, job: null, outcome: 'idle' };
    }

    try {
      if (this.beforeExecuteJobHook) {
        await this.beforeExecuteJobHook({ workerId: this.workerId, job });
      }

      if (job.jobType === 'submit_payment_intent') {
        const intent = await this.paymentService.getPaymentIntent(job.tenantId, job.paymentIntentId);

        if (intent.status === 'approved' || intent.status === 'reorged') {
          await this.broadcaster.submitPaymentIntent({
            tenantId: job.tenantId,
            paymentIntentId: job.paymentIntentId,
          });
        } else if (intent.status === 'signing' || intent.status === 'signed') {
          // Recover an intent whose previous worker crashed mid-signing or pre/post-RPC broadcast.
          await this.broadcaster.recoverCrashedSubmission({
            tenantId: job.tenantId,
            paymentIntentId: job.paymentIntentId,
          });
        } else if (
          intent.status !== 'submitted' &&
          intent.status !== 'included' &&
          intent.status !== 'finalized' &&
          intent.status !== 'unknown'
        ) {
          // Terminal/non-submittable states should fail cleanly rather than stall.
          throw new Error(`Cannot execute submit job in payment status '${intent.status}'`);
        }

        if (this.beforeCompleteSubmissionHook) {
          await this.beforeCompleteSubmissionHook({
            workerId: this.workerId,
            job,
            paymentIntentId: job.paymentIntentId,
          });
        }

        const latestIntent = await this.paymentService.getPaymentIntent(job.tenantId, job.paymentIntentId);
        const alreadyTerminal =
          latestIntent.status === 'finalized' ||
          latestIntent.status === 'failed' ||
          latestIntent.status === 'rejected' ||
          latestIntent.status === 'expired';

        const comp = await this.queue.completeSubmissionAndEnqueueReconcile({
          job,
          scheduleReconcile: !alreadyTerminal,
          reconcileDelayMs: 0,
        });

        const outcome = comp.completed ? 'submission_completed' : 'fenced';
        this.onJobProcessed?.({ workerId: this.workerId, job, outcome });
        return { claimed: true, job, outcome };
      }

      if (job.jobType === 'reconcile_payment_intent') {
        const rec = await this.recovery.reconcilePaymentIntent({
          tenantId: job.tenantId,
          paymentIntentId: job.paymentIntentId,
        });

        if (
          rec.outcome === 'reconciled_finalized' ||
          rec.outcome === 'already_terminal' ||
          rec.outcome === 'reconciled_reverted_failed'
        ) {
          const completed = await this.queue.completeJob(job);
          const outcome = completed ? 'reconcile_terminal' : 'fenced';
          this.onJobProcessed?.({ workerId: this.workerId, job, outcome });
          return { claimed: true, job, outcome };
        }

        if (job.pollCount >= this.maxReconcilePolls) {
          throw new Error(
            `Exceeded maximum reconciliation polls (${this.maxReconcilePolls}) for ${job.paymentIntentId}`,
          );
        }

        const res = await this.queue.rescheduleReconcilePoll({
          job,
          delayMs: this.reconcilePollDelayMs,
        });
        const outcome = res.rescheduled ? 'reconcile_rescheduled' : 'fenced';
        this.onJobProcessed?.({ workerId: this.workerId, job, outcome });
        return { claimed: true, job, outcome };
      }

      throw new Error(`Unsupported worker job type: ${String(job.jobType)}`);
    } catch (err) {
      if (err instanceof SimulatedWorkerTerminationError) {
        // Simulate abrupt OS crash: leave job row claimed so lease expiration recovers it.
        throw err;
      }

      const failRes = await this.queue.failOrRetryJob({
        job,
        error: err,
        baseRetryDelayMs: this.baseRetryDelayMs,
      });
      this.onJobProcessed?.({ workerId: this.workerId, job, outcome: failRes.outcome });
      return { claimed: true, job: failRes.job ?? job, outcome: failRes.outcome };
    }
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        const tick = await this.processOnce();
        if (!this.running) {
          break;
        }
        if (!tick.claimed) {
          await this.sleepInterruptible(this.pollIntervalMs);
        }
      } catch (err) {
        this.onError?.(err);
        if (err instanceof SimulatedWorkerTerminationError) {
          this.running = false;
          break;
        }
        if (this.running) {
          await this.sleepInterruptible(this.pollIntervalMs);
        }
      }
    }
  }

  private sleepInterruptible(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (!this.running || ms <= 0) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.stopResolver = null;
        resolve();
      }, ms);
      this.stopResolver = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
