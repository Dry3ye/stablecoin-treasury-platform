import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalPolicyError,
  ConcurrencyConflictError,
  IdempotencyConflictError,
  InvalidStateTransitionError,
  UnsupportedAssetError,
  assertValidPaymentTransition,
} from '@stp/contracts';
import { PaymentIntentService, PgliteDatabaseClient, runMigrations } from '@stp/treasury';

const WALLET_ADDR = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const TOKEN_ADDR = '0x1111111111111111111111111111111111111111';
const RECIPIENT_ADDR = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc';
const ALT_RECIPIENT_ADDR = '0x90f79bf6eb2c4f870365e785982e1f101e93b906';

describe('Payment state machine, idempotency, and approval binding', () => {
  const openDbs: PgliteDatabaseClient[] = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      await openDbs.pop()!.close();
    }
  });

  async function setupService(nowIso = '2026-11-26T12:00:00.000Z') {
    const db = await PgliteDatabaseClient.create();
    openDbs.push(db);
    await runMigrations(db);
    let currentNow = new Date(nowIso);
    const service = new PaymentIntentService(db, () => currentNow);

    const wallet = await service.registerWallet({
      id: 'wal_treasury',
      tenantId: 'tenant_1',
      label: 'Primary Treasury',
      address: WALLET_ADDR,
      signerKeyId: 'key_1',
    });

    const asset = await service.registerSupportedAsset({
      tenantId: 'tenant_1',
      chainId: 31337,
      tokenAddress: TOKEN_ADDR,
      symbol: 'MUSDC',
      name: 'Mock USD Coin',
      decimals: 6,
      finalityConfirmations: 3,
    });

    return {
      db,
      service,
      wallet,
      asset,
      setNow: (iso: string) => {
        currentNow = new Date(iso);
      },
    };
  }

  it('deduplicates simultaneous create requests sharing an idempotency key and rejects payload drift', async () => {
    const { service, wallet } = await setupService();

    const basePayload = {
      tenantId: 'tenant_1',
      walletId: wallet.id,
      chainId: 31337,
      tokenAddress: TOKEN_ADDR,
      recipient: RECIPIENT_ADDR,
      amount: 25_000_000n,
      feePolicy: {
        maxFeePerGasWei: 4_000_000_000n,
        maxPriorityFeePerGasWei: 1_000_000_000n,
        gasLimit: 120_000n,
      },
      expiresAt: '2026-11-27T12:00:00.000Z',
      createdBy: 'operator_alice',
      idempotencyKey: 'idem-create-001',
    };

    const [first, second] = await Promise.all([
      service.createPaymentIntent(basePayload),
      service.createPaymentIntent(basePayload),
    ]);

    expect(first.intent.id).toBe(second.intent.id);
    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);

    // Same idempotency key with different amount MUST reject
    await expect(
      service.createPaymentIntent({
        ...basePayload,
        amount: 26_000_000n,
      }),
    ).rejects.toThrow(IdempotencyConflictError);

    // Unlisted token address is rejected even if chain matches
    await expect(
      service.createPaymentIntent({
        ...basePayload,
        idempotencyKey: 'idem-create-002',
        tokenAddress: '0x9999999999999999999999999999999999999999',
      }),
    ).rejects.toThrow(UnsupportedAssetError);
  });

  it('enforces independent approver, payload digest binding, and approval invalidation on mutation', async () => {
    const { service, wallet } = await setupService();

    const { intent: draft } = await service.createPaymentIntent({
      tenantId: 'tenant_1',
      walletId: wallet.id,
      chainId: 31337,
      tokenAddress: TOKEN_ADDR,
      recipient: RECIPIENT_ADDR,
      amount: 100_000_000n,
      feePolicy: {
        maxFeePerGasWei: 4_000_000_000n,
        maxPriorityFeePerGasWei: 1_000_000_000n,
        gasLimit: 120_000n,
      },
      expiresAt: '2026-11-27T12:00:00.000Z',
      createdBy: 'operator_alice',
      idempotencyKey: 'idem-approval-1',
    });

    const pending = await service.submitForApproval('tenant_1', draft.id, draft.version);
    expect(pending.status).toBe('pending_approval');

    // Creator cannot self-approve
    await expect(
      service.approvePaymentIntent({
        tenantId: 'tenant_1',
        paymentIntentId: pending.id,
        approverId: 'operator_alice',
        expectedPayloadDigest: pending.payloadDigest,
        expectedVersion: pending.version,
      }),
    ).rejects.toThrow(ApprovalPolicyError);

    // Wrong digest cannot approve
    await expect(
      service.approvePaymentIntent({
        tenantId: 'tenant_1',
        paymentIntentId: pending.id,
        approverId: 'approver_bob',
        expectedPayloadDigest: '0'.repeat(64),
        expectedVersion: pending.version,
      }),
    ).rejects.toThrow(ApprovalPolicyError);

    // Stale version fails optimistic concurrency check
    await expect(
      service.approvePaymentIntent({
        tenantId: 'tenant_1',
        paymentIntentId: pending.id,
        approverId: 'approver_bob',
        expectedPayloadDigest: pending.payloadDigest,
        expectedVersion: 1,
      }),
    ).rejects.toThrow(ConcurrencyConflictError);

    const { intent: approved } = await service.approvePaymentIntent({
      tenantId: 'tenant_1',
      paymentIntentId: pending.id,
      approverId: 'approver_bob',
      expectedPayloadDigest: pending.payloadDigest,
      expectedVersion: pending.version,
    });
    expect(approved.status).toBe('approved');
    expect(approved.approvedDigest).toBe(approved.payloadDigest);

    // Mutating recipient invalidates the prior approval and resets to draft
    const mutated = await service.mutatePaymentIntent({
      tenantId: 'tenant_1',
      paymentIntentId: approved.id,
      expectedVersion: approved.version,
      recipient: ALT_RECIPIENT_ADDR,
      updatedBy: 'operator_alice',
    });
    expect(mutated.approvalInvalidated).toBe(true);
    expect(mutated.intent.status).toBe('draft');
    expect(mutated.intent.approvedDigest).toBeNull();
    expect(mutated.intent.payloadDigest).not.toBe(approved.payloadDigest);

    const approvals = await service.listApprovals('tenant_1', approved.id);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.invalidatedAt).not.toBeNull();

    const events = await service.listOutboxEvents('tenant_1', approved.id);
    expect(events.map((e) => e.eventType)).toContain('payment_intent.approval_invalidated');
  });

  it('transitions expired intents cleanly and enforces state transition matrix', async () => {
    const { service, wallet, setNow } = await setupService('2026-11-26T12:00:00.000Z');

    expect(() => assertValidPaymentTransition('draft', 'submitted')).toThrow(InvalidStateTransitionError);
    expect(() => assertValidPaymentTransition('finalized', 'draft')).toThrow(InvalidStateTransitionError);
    expect(() => assertValidPaymentTransition('rejected', 'approved')).toThrow(InvalidStateTransitionError);

    const { intent } = await service.createPaymentIntent({
      tenantId: 'tenant_1',
      walletId: wallet.id,
      chainId: 31337,
      tokenAddress: TOKEN_ADDR,
      recipient: RECIPIENT_ADDR,
      amount: 10_000_000n,
      feePolicy: {
        maxFeePerGasWei: 4_000_000_000n,
        maxPriorityFeePerGasWei: 1_000_000_000n,
        gasLimit: 120_000n,
      },
      expiresAt: '2026-11-26T12:05:00.000Z',
      createdBy: 'operator_alice',
      idempotencyKey: 'idem-expiry-1',
    });

    const pending = await service.submitForApproval('tenant_1', intent.id, intent.version);

    // Advance clock past expiry
    setNow('2026-11-26T12:06:00.000Z');
    await expect(
      service.approvePaymentIntent({
        tenantId: 'tenant_1',
        paymentIntentId: pending.id,
        approverId: 'approver_bob',
        expectedPayloadDigest: pending.payloadDigest,
        expectedVersion: pending.version,
      }),
    ).rejects.toThrow(ApprovalPolicyError);

    const afterExpiry = await service.getPaymentIntent('tenant_1', intent.id);
    expect(afterExpiry.status).toBe('expired');
  });
});
