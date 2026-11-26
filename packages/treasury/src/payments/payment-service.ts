import { randomUUID } from 'node:crypto';
import {
  ApprovalPolicyError,
  ApprovePaymentIntentInputSchema,
  ConcurrencyConflictError,
  CreatePaymentIntentInputSchema,
  IdempotencyConflictError,
  MutatePaymentIntentInputSchema,
  PaymentIntentNotFoundError,
  RegisterSupportedAssetInputSchema,
  RegisterWalletInputSchema,
  UnsupportedAssetError,
  WalletNotFoundError,
  assertValidPaymentTransition,
  computeApprovalPayloadDigest,
  computeRequestDigest,
  makeAssetKey,
  normalizeEvmAddress,
  parseChainId,
  type Approval,
  type ApprovePaymentIntentInput,
  type CreatePaymentIntentInput,
  type FeePolicy,
  type MutatePaymentIntentInput,
  type OutboxEvent,
  type PaymentIntent,
  type PaymentStatus,
  type RegisterSupportedAssetInput,
  type RegisterWalletInput,
  type SupportedAsset,
  type Wallet,
} from '@stp/contracts';
import {
  rowBigInt,
  rowInt,
  rowIsoTimestamp,
  type DatabaseClient,
  type DatabaseTransaction,
  type QueryExecutor,
} from '../db/types.js';

interface WalletRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  label: string;
  address: string;
  signer_key_id: string;
  active: boolean;
  version: unknown;
  created_at: unknown;
}

interface SupportedAssetRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  chain_id: unknown;
  token_address: string;
  symbol: string;
  name: string;
  decimals: unknown;
  finality_confirmations: unknown;
  active: boolean;
  created_at: unknown;
}

interface PaymentIntentRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  wallet_id: string;
  chain_id: unknown;
  token_address: string;
  recipient: string;
  amount: unknown;
  fee_policy: {
    maxFeePerGasWei: string;
    maxPriorityFeePerGasWei: string;
    gasLimit: string;
  };
  expires_at: unknown;
  status: PaymentStatus;
  payload_digest: string;
  approved_digest: string | null;
  approved_by: string | null;
  approved_at: unknown;
  rejected_reason: string | null;
  created_by: string;
  version: unknown;
  created_at: unknown;
  updated_at: unknown;
}

interface ApprovalRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  payment_intent_id: string;
  approver_id: string;
  decision: 'approved' | 'rejected';
  payload_digest: string;
  reason: string | null;
  invalidated_at: unknown;
  created_at: unknown;
}

interface OutboxRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: unknown;
  published_at: unknown;
}

function serializeFeePolicy(fp: FeePolicy): Record<string, string> {
  return {
    maxFeePerGasWei: fp.maxFeePerGasWei.toString(),
    maxPriorityFeePerGasWei: fp.maxPriorityFeePerGasWei.toString(),
    gasLimit: fp.gasLimit.toString(),
  };
}

function parseFeePolicyRow(raw: PaymentIntentRow['fee_policy']): FeePolicy {
  return {
    maxFeePerGasWei: rowBigInt(raw.maxFeePerGasWei, 'fee_policy.maxFeePerGasWei'),
    maxPriorityFeePerGasWei: rowBigInt(raw.maxPriorityFeePerGasWei, 'fee_policy.maxPriorityFeePerGasWei'),
    gasLimit: rowBigInt(raw.gasLimit, 'fee_policy.gasLimit'),
  };
}

export function mapWalletRow(row: WalletRow): Wallet {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    label: row.label,
    address: normalizeEvmAddress(row.address),
    signerKeyId: row.signer_key_id,
    active: row.active,
    version: rowInt(row.version, 'version'),
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
  };
}

export function mapSupportedAssetRow(row: SupportedAssetRow): SupportedAsset {
  const chainId = parseChainId(rowInt(row.chain_id, 'chain_id'));
  const tokenAddress = normalizeEvmAddress(row.token_address);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    chainId,
    tokenAddress,
    assetKey: makeAssetKey(chainId, tokenAddress),
    symbol: row.symbol,
    name: row.name,
    decimals: rowInt(row.decimals, 'decimals'),
    finalityConfirmations: rowInt(row.finality_confirmations, 'finality_confirmations'),
    active: row.active,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
  };
}

export function mapPaymentIntentRow(row: PaymentIntentRow): PaymentIntent {
  const chainId = parseChainId(rowInt(row.chain_id, 'chain_id'));
  const tokenAddress = normalizeEvmAddress(row.token_address);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    walletId: row.wallet_id,
    chainId,
    tokenAddress,
    assetKey: makeAssetKey(chainId, tokenAddress),
    recipient: normalizeEvmAddress(row.recipient),
    amount: rowBigInt(row.amount, 'amount'),
    feePolicy: parseFeePolicyRow(row.fee_policy),
    expiresAt: rowIsoTimestamp(row.expires_at, 'expires_at'),
    status: row.status,
    payloadDigest: row.payload_digest,
    approvedDigest: row.approved_digest,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at !== null ? rowIsoTimestamp(row.approved_at, 'approved_at') : null,
    rejectedReason: row.rejected_reason,
    createdBy: row.created_by,
    version: rowInt(row.version, 'version'),
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
    updatedAt: rowIsoTimestamp(row.updated_at, 'updated_at'),
  };
}

function mapApprovalRow(row: ApprovalRow): Approval {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    paymentIntentId: row.payment_intent_id,
    approverId: row.approver_id,
    decision: row.decision,
    payloadDigest: row.payload_digest,
    reason: row.reason,
    invalidatedAt: row.invalidated_at !== null ? rowIsoTimestamp(row.invalidated_at, 'invalidated_at') : null,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
  };
}

function mapOutboxRow(row: OutboxRow): OutboxEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: row.payload,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
    publishedAt: row.published_at !== null ? rowIsoTimestamp(row.published_at, 'published_at') : null,
  };
}

export class PaymentIntentService {
  constructor(
    private readonly db: DatabaseClient,
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  public async registerWallet(rawInput: RegisterWalletInput): Promise<Wallet> {
    const parsed = RegisterWalletInputSchema.parse(rawInput);
    const id = parsed.id ?? `wal_${randomUUID()}`;
    const res = await this.db.query<WalletRow>(
      `INSERT INTO wallets (id, tenant_id, label, address, signer_key_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [id, parsed.tenantId, parsed.label, parsed.address, parsed.signerKeyId],
    );
    if (!res.rows[0]) {
      throw new Error('Failed to register wallet');
    }
    return mapWalletRow(res.rows[0]);
  }

  public async getWallet(tenantId: string, walletId: string, exec: QueryExecutor = this.db): Promise<Wallet> {
    const res = await exec.query<WalletRow>(
      `SELECT * FROM wallets WHERE tenant_id = $1 AND id = $2`,
      [tenantId, walletId],
    );
    if (!res.rows[0]) {
      throw new WalletNotFoundError(`Wallet ${walletId} not found for tenant ${tenantId}`, {
        tenantId,
        walletId,
      });
    }
    return mapWalletRow(res.rows[0]);
  }

  public async registerSupportedAsset(rawInput: RegisterSupportedAssetInput): Promise<SupportedAsset> {
    const parsed = RegisterSupportedAssetInputSchema.parse(rawInput);
    const id = parsed.id ?? `ast_${randomUUID()}`;
    const res = await this.db.query<SupportedAssetRow>(
      `INSERT INTO supported_assets (
        id, tenant_id, chain_id, token_address, symbol, name, decimals, finality_confirmations
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        id,
        parsed.tenantId,
        parsed.chainId,
        parsed.tokenAddress,
        parsed.symbol,
        parsed.name,
        parsed.decimals,
        parsed.finalityConfirmations,
      ],
    );
    if (!res.rows[0]) {
      throw new Error('Failed to register supported asset');
    }
    return mapSupportedAssetRow(res.rows[0]);
  }

  public async getSupportedAsset(
    tenantId: string,
    chainId: number,
    tokenAddress: string,
    exec: QueryExecutor = this.db,
  ): Promise<SupportedAsset> {
    const c = parseChainId(chainId);
    const addr = normalizeEvmAddress(tokenAddress);
    const res = await exec.query<SupportedAssetRow>(
      `SELECT * FROM supported_assets
       WHERE tenant_id = $1 AND chain_id = $2 AND token_address = $3 AND active = TRUE`,
      [tenantId, c, addr],
    );
    if (!res.rows[0]) {
      throw new UnsupportedAssetError(
        `Asset (${c}, ${addr}) is not allowlisted for tenant ${tenantId}`,
        { tenantId, chainId: c, tokenAddress: addr },
      );
    }
    return mapSupportedAssetRow(res.rows[0]);
  }

  public async createPaymentIntent(
    rawInput: CreatePaymentIntentInput,
  ): Promise<{ intent: PaymentIntent; created: boolean }> {
    const parsed = CreatePaymentIntentInputSchema.parse(rawInput);
    const expiresAtIso = new Date(parsed.expiresAt).toISOString();

    const autoSubmitForApproval = parsed.autoSubmitForApproval ?? false;
    const requestDigest = computeRequestDigest({
      tenantId: parsed.tenantId,
      walletId: parsed.walletId,
      chainId: parsed.chainId,
      tokenAddress: parsed.tokenAddress,
      recipient: parsed.recipient,
      amount: parsed.amount.toString(),
      feePolicy: serializeFeePolicy(parsed.feePolicy),
      expiresAt: expiresAtIso,
      createdBy: parsed.createdBy,
      ...(autoSubmitForApproval ? { autoSubmitForApproval: true } : {}),
    });

    const payloadDigest = computeApprovalPayloadDigest({
      tenantId: parsed.tenantId,
      walletId: parsed.walletId,
      chainId: parsed.chainId,
      tokenAddress: parsed.tokenAddress,
      recipient: parsed.recipient,
      amount: parsed.amount,
      feePolicy: parsed.feePolicy,
      expiresAt: expiresAtIso,
    });

    return this.db.transaction(async (tx) => {
      const wallet = await this.getWallet(parsed.tenantId, parsed.walletId, tx);
      if (!wallet.active) {
        throw new WalletNotFoundError(`Wallet ${wallet.id} is inactive`);
      }
      await this.getSupportedAsset(parsed.tenantId, parsed.chainId, parsed.tokenAddress, tx);

      const candidateId = parsed.id ?? `pi_${randomUUID()}`;
      const idemInsert = await tx.query<{ resource_id: string }>(
        `INSERT INTO idempotency_keys (tenant_id, scope, idempotency_key, request_digest, resource_id)
         VALUES ($1, 'create_payment_intent', $2, $3, $4)
         ON CONFLICT (tenant_id, scope, idempotency_key) DO NOTHING
         RETURNING resource_id`,
        [parsed.tenantId, parsed.idempotencyKey, requestDigest, candidateId],
      );

      if (idemInsert.rowCount === 0) {
        const existingIdem = await tx.query<{ request_digest: string; resource_id: string }>(
          `SELECT request_digest, resource_id FROM idempotency_keys
           WHERE tenant_id = $1 AND scope = 'create_payment_intent' AND idempotency_key = $2
           FOR UPDATE`,
          [parsed.tenantId, parsed.idempotencyKey],
        );
        const row = existingIdem.rows[0];
        if (!row) {
          throw new Error('Idempotency key conflict resolution failed to find existing row');
        }
        if (row.request_digest !== requestDigest) {
          const { IdempotencyConflictError } = await import('@stp/contracts');
          throw new IdempotencyConflictError(
            `Idempotency key '${parsed.idempotencyKey}' cannot be reused with a different request payload`,
            { idempotencyKey: parsed.idempotencyKey },
          );
        }
        const existingIntent = await this.getPaymentIntent(parsed.tenantId, row.resource_id, tx);
        return { intent: existingIntent, created: false };
      }

      if (autoSubmitForApproval && this.nowFn().getTime() >= new Date(expiresAtIso).getTime()) {
        throw new ApprovalPolicyError(
          `PaymentIntent ${candidateId} expires at ${expiresAtIso} and cannot be submitted for approval`,
          { expiresAt: expiresAtIso },
        );
      }

      const initialStatus: PaymentStatus = autoSubmitForApproval ? 'pending_approval' : 'draft';
      const initialVersion = autoSubmitForApproval ? 2 : 1;

      const inserted = await tx.query<PaymentIntentRow>(
        `INSERT INTO payment_intents (
          id, tenant_id, wallet_id, chain_id, token_address, recipient, amount,
          fee_policy, expires_at, status, payload_digest, created_by, version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
        RETURNING *`,
        [
          candidateId,
          parsed.tenantId,
          parsed.walletId,
          parsed.chainId,
          parsed.tokenAddress,
          parsed.recipient,
          parsed.amount.toString(),
          JSON.stringify(serializeFeePolicy(parsed.feePolicy)),
          expiresAtIso,
          initialStatus,
          payloadDigest,
          parsed.createdBy,
          initialVersion,
        ],
      );
      const intentRow = inserted.rows[0];
      if (!intentRow) {
        throw new Error('Failed to insert payment_intents row');
      }

      await this.appendOutboxEvent(tx, parsed.tenantId, 'payment_intent', candidateId, 'payment_intent.created', {
        paymentIntentId: candidateId,
        chainId: parsed.chainId,
        tokenAddress: parsed.tokenAddress,
        amount: parsed.amount.toString(),
        payloadDigest,
      });

      if (autoSubmitForApproval) {
        await this.appendOutboxEvent(
          tx,
          parsed.tenantId,
          'payment_intent',
          candidateId,
          'payment_intent.pending_approval',
          {
            paymentIntentId: candidateId,
            payloadDigest,
            version: initialVersion,
          },
        );
      }

      return { intent: mapPaymentIntentRow(intentRow), created: true };
    });
  }

  public async getPaymentIntent(
    tenantId: string,
    paymentIntentId: string,
    exec: QueryExecutor = this.db,
  ): Promise<PaymentIntent> {
    const res = await exec.query<PaymentIntentRow>(
      `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2`,
      [tenantId, paymentIntentId],
    );
    if (!res.rows[0]) {
      throw new PaymentIntentNotFoundError(`PaymentIntent ${paymentIntentId} not found`, {
        tenantId,
        paymentIntentId,
      });
    }
    return mapPaymentIntentRow(res.rows[0]);
  }

  public async submitForApproval(
    tenantId: string,
    paymentIntentId: string,
    expectedVersion: number,
  ): Promise<PaymentIntent> {
    let expiredFailure: ApprovalPolicyError | null = null;

    const intent = await this.db.transaction(async (tx) => {
      const current = await this.lockIntentForUpdate(tx, tenantId, paymentIntentId, expectedVersion);
      if (this.nowFn().getTime() >= new Date(current.expiresAt).getTime()) {
        assertValidPaymentTransition(current.status, 'expired');
        await this.markIntentExpiredInTx(tx, current);
        expiredFailure = new ApprovalPolicyError(
          `PaymentIntent ${paymentIntentId} has expired at ${current.expiresAt}`,
          { paymentIntentId, expiresAt: current.expiresAt },
        );
        return current;
      }

      assertValidPaymentTransition(current.status, 'pending_approval');
      const res = await tx.query<PaymentIntentRow>(
        `UPDATE payment_intents
         SET status = 'pending_approval', version = version + 1, updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2 AND version = $3
         RETURNING *`,
        [tenantId, paymentIntentId, expectedVersion],
      );
      const updated = res.rows[0];
      if (!updated) {
        throw new ConcurrencyConflictError('Concurrent modification on submitForApproval');
      }

      await this.appendOutboxEvent(
        tx,
        tenantId,
        'payment_intent',
        paymentIntentId,
        'payment_intent.pending_approval',
        {
          paymentIntentId,
          payloadDigest: current.payloadDigest,
          version: current.version + 1,
        },
      );

      return mapPaymentIntentRow(updated);
    });

    if (expiredFailure) {
      throw expiredFailure;
    }
    return intent;
  }

  /**
   * Mutates payment fields before signing.
   * Per invariant §8: approval binds chain, asset, recipient, amount, fee policy and expiry;
   * any mutation invalidates existing approvals and resets status to 'draft'.
   */
  public async mutatePaymentIntent(
    rawInput: MutatePaymentIntentInput,
  ): Promise<{ intent: PaymentIntent; approvalInvalidated: boolean }> {
    const parsed = MutatePaymentIntentInputSchema.parse(rawInput);

    return this.db.transaction(async (tx) => {
      const current = await this.lockIntentForUpdate(
        tx,
        parsed.tenantId,
        parsed.paymentIntentId,
        parsed.expectedVersion,
      );

      if (current.status !== 'draft' && current.status !== 'pending_approval' && current.status !== 'approved') {
        assertValidPaymentTransition(current.status, 'draft');
      }

      const nextChainId = parsed.chainId ?? current.chainId;
      const nextTokenAddress = parsed.tokenAddress ?? current.tokenAddress;
      const nextRecipient = parsed.recipient ?? current.recipient;
      const nextAmount = parsed.amount ?? current.amount;
      const nextFeePolicy = parsed.feePolicy ?? current.feePolicy;
      const nextExpiresAt = parsed.expiresAt ? new Date(parsed.expiresAt).toISOString() : current.expiresAt;

      await this.getSupportedAsset(parsed.tenantId, nextChainId, nextTokenAddress, tx);

      const nextDigest = computeApprovalPayloadDigest({
        tenantId: current.tenantId,
        walletId: current.walletId,
        chainId: nextChainId,
        tokenAddress: nextTokenAddress,
        recipient: nextRecipient,
        amount: nextAmount,
        feePolicy: nextFeePolicy,
        expiresAt: nextExpiresAt,
      });

      const changed = nextDigest !== current.payloadDigest;
      const hadApprovalFlow = current.status === 'pending_approval' || current.status === 'approved';
      const approvalInvalidated = changed && hadApprovalFlow;
      const nextStatus: PaymentStatus = changed ? 'draft' : current.status;

      if (approvalInvalidated) {
        await tx.query(
          `UPDATE approvals
           SET invalidated_at = NOW()
           WHERE tenant_id = $1 AND payment_intent_id = $2 AND invalidated_at IS NULL`,
          [parsed.tenantId, parsed.paymentIntentId],
        );
      }

      const res = await tx.query<PaymentIntentRow>(
        `UPDATE payment_intents
         SET chain_id = $1,
             token_address = $2,
             recipient = $3,
             amount = $4,
             fee_policy = $5::jsonb,
             expires_at = $6,
             payload_digest = $7,
             status = $8,
             approved_digest = CASE WHEN $9 THEN NULL ELSE approved_digest END,
             approved_by = CASE WHEN $9 THEN NULL ELSE approved_by END,
             approved_at = CASE WHEN $9 THEN NULL ELSE approved_at END,
             version = version + 1,
             updated_at = NOW()
         WHERE tenant_id = $10 AND id = $11 AND version = $12
         RETURNING *`,
        [
          nextChainId,
          nextTokenAddress,
          nextRecipient,
          nextAmount.toString(),
          JSON.stringify(serializeFeePolicy(nextFeePolicy)),
          nextExpiresAt,
          nextDigest,
          nextStatus,
          changed,
          parsed.tenantId,
          parsed.paymentIntentId,
          parsed.expectedVersion,
        ],
      );
      const updated = res.rows[0];
      if (!updated) {
        throw new ConcurrencyConflictError('Concurrent modification on mutatePaymentIntent');
      }

      await this.appendOutboxEvent(
        tx,
        parsed.tenantId,
        'payment_intent',
        parsed.paymentIntentId,
        approvalInvalidated ? 'payment_intent.approval_invalidated' : 'payment_intent.updated',
        {
          paymentIntentId: parsed.paymentIntentId,
          previousDigest: current.payloadDigest,
          newDigest: nextDigest,
          approvalInvalidated,
          updatedBy: parsed.updatedBy,
        },
      );

      return { intent: mapPaymentIntentRow(updated), approvalInvalidated };
    });
  }

  public async approvePaymentIntent(rawInput: ApprovePaymentIntentInput): Promise<{
    intent: PaymentIntent;
    approval: Approval;
    replayed: boolean;
  }> {
    const parsed = ApprovePaymentIntentInputSchema.parse(rawInput);
    let expiredFailure: ApprovalPolicyError | null = null;

    const approvalDigest = computeRequestDigest({
      tenantId: parsed.tenantId,
      paymentIntentId: parsed.paymentIntentId,
      approverId: parsed.approverId,
      expectedPayloadDigest: parsed.expectedPayloadDigest,
      expectedVersion: parsed.expectedVersion,
    });

    const result = await this.db.transaction(async (tx) => {
      const approvalId = `apr_${randomUUID()}`;
      if (parsed.idempotencyKey !== undefined) {
        const scope = `approve_payment_intent:${parsed.paymentIntentId}`;
        const idemInsert = await tx.query<{ resource_id: string }>(
          `INSERT INTO idempotency_keys (tenant_id, scope, idempotency_key, request_digest, resource_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, scope, idempotency_key) DO NOTHING
           RETURNING resource_id`,
          [parsed.tenantId, scope, parsed.idempotencyKey, approvalDigest, approvalId],
        );

        if (idemInsert.rowCount === 0) {
          const existingIdem = await tx.query<{ request_digest: string; resource_id: string }>(
            `SELECT request_digest, resource_id FROM idempotency_keys
             WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3
             FOR UPDATE`,
            [parsed.tenantId, scope, parsed.idempotencyKey],
          );
          const row = existingIdem.rows[0];
          if (!row) {
            throw new Error('Idempotency key conflict resolution failed to find approval record');
          }
          if (row.request_digest !== approvalDigest) {
            throw new IdempotencyConflictError(
              `Idempotency key '${parsed.idempotencyKey}' cannot be reused with a different approval payload`,
              { idempotencyKey: parsed.idempotencyKey },
            );
          }
          const existingIntent = await this.getPaymentIntent(parsed.tenantId, parsed.paymentIntentId, tx);
          const aprRes = await tx.query<ApprovalRow>(
            `SELECT * FROM approvals WHERE tenant_id = $1 AND id = $2`,
            [parsed.tenantId, row.resource_id],
          );
          if (!aprRes.rows[0]) {
            throw new Error(`Approval ${row.resource_id} missing for idempotent replay`);
          }
          return {
            intent: existingIntent,
            approval: mapApprovalRow(aprRes.rows[0]),
            replayed: true,
          };
        }
      }

      const current = await this.lockIntentForUpdate(
        tx,
        parsed.tenantId,
        parsed.paymentIntentId,
        parsed.expectedVersion,
      );

      if (this.nowFn().getTime() >= new Date(current.expiresAt).getTime()) {
        assertValidPaymentTransition(current.status, 'expired');
        await this.markIntentExpiredInTx(tx, current);
        expiredFailure = new ApprovalPolicyError(
          `Cannot approve expired PaymentIntent ${parsed.paymentIntentId}`,
          { paymentIntentId: parsed.paymentIntentId, expiresAt: current.expiresAt },
        );
        return null;
      }

      assertValidPaymentTransition(current.status, 'approved');

      if (parsed.approverId === current.createdBy) {
        throw new ApprovalPolicyError(
          `Independent approver required: creator '${current.createdBy}' cannot self-approve`,
          { paymentIntentId: current.id, actorId: parsed.approverId },
        );
      }

      if (parsed.expectedPayloadDigest !== current.payloadDigest) {
        throw new ApprovalPolicyError(
          `Approval payload digest mismatch: expected '${parsed.expectedPayloadDigest}', actual '${current.payloadDigest}'`,
          {
            paymentIntentId: current.id,
            expectedPayloadDigest: parsed.expectedPayloadDigest,
            actualPayloadDigest: current.payloadDigest,
          },
        );
      }

      const approvalInsert = await tx.query<ApprovalRow>(
        `INSERT INTO approvals (id, tenant_id, payment_intent_id, approver_id, decision, payload_digest)
         VALUES ($1, $2, $3, $4, 'approved', $5)
         RETURNING *`,
        [approvalId, parsed.tenantId, parsed.paymentIntentId, parsed.approverId, current.payloadDigest],
      );

      const intentUpdate = await tx.query<PaymentIntentRow>(
        `UPDATE payment_intents
         SET status = 'approved',
             approved_digest = $1,
             approved_by = $2,
             approved_at = NOW(),
             version = version + 1,
             updated_at = NOW()
         WHERE tenant_id = $3 AND id = $4 AND version = $5
         RETURNING *`,
        [
          current.payloadDigest,
          parsed.approverId,
          parsed.tenantId,
          parsed.paymentIntentId,
          parsed.expectedVersion,
        ],
      );

      const approvalRow = approvalInsert.rows[0];
      const intentRow = intentUpdate.rows[0];
      if (!approvalRow || !intentRow) {
        throw new ConcurrencyConflictError('Concurrent modification on approvePaymentIntent');
      }

      await this.appendOutboxEvent(tx, parsed.tenantId, 'payment_intent', current.id, 'payment_intent.approved', {
        paymentIntentId: current.id,
        approvalId,
        approverId: parsed.approverId,
        payloadDigest: current.payloadDigest,
      });

      return {
        intent: mapPaymentIntentRow(intentRow),
        approval: mapApprovalRow(approvalRow),
        replayed: false,
      };
    });

    if (expiredFailure) {
      throw expiredFailure;
    }
    if (!result) {
      throw new Error('Unexpected null result from approvePaymentIntent');
    }
    return result;
  }

  public async rejectPaymentIntent(params: {
    tenantId: string;
    paymentIntentId: string;
    actorId: string;
    reason: string;
    expectedVersion: number;
    idempotencyKey?: string;
  }): Promise<PaymentIntent> {
    const rejectDigest = computeRequestDigest({
      tenantId: params.tenantId,
      paymentIntentId: params.paymentIntentId,
      actorId: params.actorId,
      reason: params.reason,
      expectedVersion: params.expectedVersion,
    });

    return this.db.transaction(async (tx) => {
      if (params.idempotencyKey !== undefined) {
        const scope = `reject_payment_intent:${params.paymentIntentId}`;
        const idemInsert = await tx.query<{ resource_id: string }>(
          `INSERT INTO idempotency_keys (tenant_id, scope, idempotency_key, request_digest, resource_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, scope, idempotency_key) DO NOTHING
           RETURNING resource_id`,
          [params.tenantId, scope, params.idempotencyKey, rejectDigest, params.paymentIntentId],
        );
        if (idemInsert.rowCount === 0) {
          const existingIdem = await tx.query<{ request_digest: string }>(
            `SELECT request_digest FROM idempotency_keys
             WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3
             FOR UPDATE`,
            [params.tenantId, scope, params.idempotencyKey],
          );
          if (existingIdem.rows[0]?.request_digest !== rejectDigest) {
            throw new IdempotencyConflictError(
              `Idempotency key '${params.idempotencyKey}' cannot be reused with a different rejection payload`,
              { idempotencyKey: params.idempotencyKey },
            );
          }
          return this.getPaymentIntent(params.tenantId, params.paymentIntentId, tx);
        }
      }

      const current = await this.lockIntentForUpdate(
        tx,
        params.tenantId,
        params.paymentIntentId,
        params.expectedVersion,
      );
      assertValidPaymentTransition(current.status, 'rejected');

      await tx.query(
        `INSERT INTO approvals (id, tenant_id, payment_intent_id, approver_id, decision, payload_digest, reason)
         VALUES ($1, $2, $3, $4, 'rejected', $5, $6)`,
        [
          `apr_${randomUUID()}`,
          params.tenantId,
          params.paymentIntentId,
          params.actorId,
          current.payloadDigest,
          params.reason,
        ],
      );

      const res = await tx.query<PaymentIntentRow>(
        `UPDATE payment_intents
         SET status = 'rejected',
             rejected_reason = $1,
             version = version + 1,
             updated_at = NOW()
         WHERE tenant_id = $2 AND id = $3 AND version = $4
         RETURNING *`,
        [params.reason, params.tenantId, params.paymentIntentId, params.expectedVersion],
      );
      const updated = res.rows[0];
      if (!updated) {
        throw new ConcurrencyConflictError('Concurrent modification on rejectPaymentIntent');
      }

      await this.appendOutboxEvent(tx, params.tenantId, 'payment_intent', current.id, 'payment_intent.rejected', {
        paymentIntentId: current.id,
        actorId: params.actorId,
        reason: params.reason,
      });

      return mapPaymentIntentRow(updated);
    });
  }

  public async listPaymentIntents(
    tenantId: string,
    filters: { status?: PaymentStatus; walletId?: string } = {},
  ): Promise<PaymentIntent[]> {
    const clauses: string[] = ['tenant_id = $1'];
    const values: unknown[] = [tenantId];
    if (filters.status) {
      values.push(filters.status);
      clauses.push(`status = $${values.length}`);
    }
    if (filters.walletId) {
      values.push(filters.walletId);
      clauses.push(`wallet_id = $${values.length}`);
    }
    const res = await this.db.query<PaymentIntentRow>(
      `SELECT * FROM payment_intents WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`,
      values,
    );
    return res.rows.map(mapPaymentIntentRow);
  }

  public async listApprovals(tenantId: string, paymentIntentId: string): Promise<Approval[]> {
    const res = await this.db.query<ApprovalRow>(
      `SELECT * FROM approvals WHERE tenant_id = $1 AND payment_intent_id = $2 ORDER BY created_at ASC`,
      [tenantId, paymentIntentId],
    );
    return res.rows.map(mapApprovalRow);
  }

  public async listOutboxEvents(tenantId: string, aggregateId?: string): Promise<OutboxEvent[]> {
    const res = aggregateId
      ? await this.db.query<OutboxRow>(
          `SELECT * FROM outbox_events WHERE tenant_id = $1 AND aggregate_id = $2 ORDER BY created_at ASC`,
          [tenantId, aggregateId],
        )
      : await this.db.query<OutboxRow>(
          `SELECT * FROM outbox_events WHERE tenant_id = $1 ORDER BY created_at ASC`,
          [tenantId],
        );
    return res.rows.map(mapOutboxRow);
  }

  private async lockIntentForUpdate(
    tx: DatabaseTransaction,
    tenantId: string,
    paymentIntentId: string,
    expectedVersion: number,
  ): Promise<PaymentIntent> {
    const res = await tx.query<PaymentIntentRow>(
      `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [tenantId, paymentIntentId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new PaymentIntentNotFoundError(`PaymentIntent ${paymentIntentId} not found`, {
        tenantId,
        paymentIntentId,
      });
    }
    const intent = mapPaymentIntentRow(row);
    if (intent.version !== expectedVersion) {
      throw new ConcurrencyConflictError(
        `Version mismatch for PaymentIntent ${paymentIntentId}: expected ${expectedVersion}, actual ${intent.version}`,
        { paymentIntentId, expectedVersion, actualVersion: intent.version },
      );
    }
    return intent;
  }

  private async markIntentExpiredInTx(tx: DatabaseTransaction, current: PaymentIntent): Promise<void> {
    await tx.query(
      `UPDATE payment_intents
       SET status = 'expired', version = version + 1, updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2 AND version = $3`,
      [current.tenantId, current.id, current.version],
    );
    await this.appendOutboxEvent(tx, current.tenantId, 'payment_intent', current.id, 'payment_intent.expired', {
      paymentIntentId: current.id,
      expiresAt: current.expiresAt,
    });
  }

  private async appendOutboxEvent(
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
