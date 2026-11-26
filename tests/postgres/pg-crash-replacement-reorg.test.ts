import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { EvmAddress, EvmRpcAdapter, ExternalSignerAdapter, HexBytes, TxHash } from '@stp/contracts';
import {
  BroadcastRecoveryService,
  EdrEvmRpcAdapter,
  LedgerService,
  LocalEvmChain,
  LocalTestExternalSigner,
  NonceCoordinator,
  PaymentBroadcaster,
  PaymentIntentService,
} from '@stp/treasury';
import {
  startRealPostgresCluster,
  type IsolatedPostgresDatabase,
  type RealPostgresCluster,
} from '../helpers/postgres-harness.js';

const DEPLOYER_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const TREASURY_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const TREASURY_ADDRESS = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as EvmAddress;
const RECIPIENT_A = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as EvmAddress;

class SimulatedProcessCrashError extends Error {
  constructor(stage: string) {
    super(`Simulated process crash at stage: ${stage}`);
    this.name = 'SimulatedProcessCrashError';
  }
}

async function setupEnv(
  cluster: RealPostgresCluster,
  openDbs: IsolatedPostgresDatabase[],
  options: { autoMine?: boolean; finalityConfirmations?: number } = {},
) {
  const iso = await cluster.createIsolatedDatabase({ migrate: true });
  openDbs.push(iso);

  const chain = await LocalEvmChain.start({
    chainId: 31337,
    autoMine: options.autoMine ?? true,
    fundedAccounts: [
      { address: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', balanceWei: 100n * 10n ** 18n },
      { address: TREASURY_ADDRESS, balanceWei: 100n * 10n ** 18n },
    ],
  });

  const initialSupply = 1_000_000_000n;
  const { tokenAddress } = await chain.deployMockUsdc({
    deployerPrivateKey: DEPLOYER_KEY,
    initialHolder: TREASURY_ADDRESS,
    initialSupply,
  });

  const rpc = new EdrEvmRpcAdapter(chain);
  const signer = new LocalTestExternalSigner({ signer_pg: TREASURY_KEY });
  const paymentService = new PaymentIntentService(iso.db);
  const ledgerService = new LedgerService(iso.db);
  const nonceCoordinator = new NonceCoordinator();

  const wallet = await paymentService.registerWallet({
    id: 'wal_pg_main',
    tenantId: 'tenant_pg',
    label: 'Real PG Treasury Wallet',
    address: TREASURY_ADDRESS,
    signerKeyId: 'signer_pg',
  });
  await paymentService.registerSupportedAsset({
    tenantId: 'tenant_pg',
    chainId: 31337,
    tokenAddress,
    symbol: 'USDC',
    name: 'Mock USDC',
    decimals: 6,
    finalityConfirmations: options.finalityConfirmations ?? 1,
  });

  const accounts = await ledgerService.ensureStandardWalletAccounts({
    tenantId: 'tenant_pg',
    walletId: wallet.id,
    chainId: 31337,
    tokenAddress,
  });

  await ledgerService.postJournalEntry({
    tenantId: 'tenant_pg',
    chainId: 31337,
    tokenAddress,
    postingTier: 'finalized',
    referenceType: 'funding',
    referenceId: 'init_fund',
    description: 'Initial treasury funding',
    idempotencyKey: 'pg-init-fund-1',
    lines: [
      { accountId: accounts.walletAssetAccount.id, chainId: 31337, tokenAddress, side: 'debit', amount: initialSupply },
      { accountId: accounts.capitalAccount.id, chainId: 31337, tokenAddress, side: 'credit', amount: initialSupply },
    ],
  });

  return {
    iso,
    chain,
    tokenAddress,
    initialSupply,
    rpc,
    signer,
    paymentService,
    ledgerService,
    nonceCoordinator,
    wallet,
    accounts,
  };
}

async function createAndApproveIntent(
  paymentService: PaymentIntentService,
  tokenAddress: EvmAddress,
  amount: bigint,
  idempotencyKey: string,
  recipient: EvmAddress = RECIPIENT_A,
) {
  const { intent: draft } = await paymentService.createPaymentIntent({
    tenantId: 'tenant_pg',
    walletId: 'wal_pg_main',
    chainId: 31337,
    tokenAddress,
    recipient,
    amount,
    feePolicy: {
      maxFeePerGasWei: 20_000_000_000n,
      maxPriorityFeePerGasWei: 2_000_000_000n,
      gasLimit: 120_000n,
    },
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    createdBy: 'operator_1',
    idempotencyKey,
  });
  const pending = await paymentService.submitForApproval('tenant_pg', draft.id, draft.version);
  const { intent: approved } = await paymentService.approvePaymentIntent({
    tenantId: 'tenant_pg',
    paymentIntentId: pending.id,
    approverId: 'approver_1',
    expectedPayloadDigest: pending.payloadDigest,
    expectedVersion: pending.version,
  });
  return approved;
}

describe('Real PostgreSQL: 4-point crash injection recovery, replacement, and reorg reinclusion', () => {
  let cluster: RealPostgresCluster;
  const openDbs: IsolatedPostgresDatabase[] = [];

  beforeAll(async () => {
    cluster = await startRealPostgresCluster();
  });

  afterEach(async () => {
    while (openDbs.length > 0) {
      await openDbs.pop()!.close();
    }
  });

  afterAll(async () => {
    await cluster.stop();
  });

  it('recovers cleanly from crashes after nonce reservation, after signing, before broadcast, and after RPC acceptance without duplicate transfers', async () => {
    const env = await setupEnv(cluster, openDbs, { autoMine: true, finalityConfirmations: 1 });
    const amount = 10_000_000n;

    let signCalls = 0;
    let sendCalls = 0;

    const spySigner: ExternalSignerAdapter = {
      getSignerAddress: (keyId) => env.signer.getSignerAddress(keyId),
      signTransaction: async (req) => {
        signCalls += 1;
        return env.signer.signTransaction(req);
      },
    };
    const spyRpc: EvmRpcAdapter = {
      getChainId: () => env.rpc.getChainId(),
      getBlockNumber: () => env.rpc.getBlockNumber(),
      getTransactionCount: (addr, tag) => env.rpc.getTransactionCount(addr, tag),
      getFeeData: () => env.rpc.getFeeData(),
      estimateGas: (tx) => env.rpc.estimateGas(tx),
      sendRawTransaction: async (raw: HexBytes): Promise<TxHash> => {
        sendCalls += 1;
        return env.rpc.sendRawTransaction(raw);
      },
      getTransactionByHash: (txHash) => env.rpc.getTransactionByHash(txHash),
      getTransactionReceipt: (txHash) => env.rpc.getTransactionReceipt(txHash),
      readErc20Balance: (token, owner) => env.rpc.readErc20Balance(token, owner),
    };

    // --- Crash 1: after nonce reservation (before signer call) ---
    const intent1 = await createAndApproveIntent(env.paymentService, env.tokenAddress, amount, 'crash-1');
    const crashWorker1 = new PaymentBroadcaster({
      db: env.iso.openSeparateConnection(),
      paymentService: new PaymentIntentService(env.iso.db),
      nonceCoordinator: env.nonceCoordinator,
      signer: spySigner,
      rpc: spyRpc,
      afterNonceReservedHook: async () => {
        throw new SimulatedProcessCrashError('after_nonce_reserved');
      },
    });
    await expect(
      crashWorker1.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent1.id }),
    ).rejects.toThrow(SimulatedProcessCrashError);

    const stateAfterCrash1 = await env.paymentService.getPaymentIntent('tenant_pg', intent1.id);
    expect(stateAfterCrash1.status).toBe('signing');
    expect(signCalls).toBe(0);
    expect(sendCalls).toBe(0);

    // Restart fresh worker & connection pool -> recover from persisted DB state
    const restartConn1 = env.iso.openSeparateConnection();
    const restartBroadcaster1 = new PaymentBroadcaster({
      db: restartConn1,
      paymentService: new PaymentIntentService(restartConn1),
      nonceCoordinator: new NonceCoordinator(),
      signer: spySigner,
      rpc: spyRpc,
    });
    const recSubmit1 = await restartBroadcaster1.recoverCrashedSubmission({
      tenantId: 'tenant_pg',
      paymentIntentId: intent1.id,
    });
    expect(recSubmit1.disposition).toBe('submitted');
    expect(recSubmit1.signingRequest!.nonce).toBe(0n);
    expect(signCalls).toBe(1);
    expect(sendCalls).toBe(1);

    // --- Crash 2: after signing, before persisting signing_requests/broadcast_attempts ---
    const intent2 = await createAndApproveIntent(env.paymentService, env.tokenAddress, amount, 'crash-2');
    const crashWorker2 = new PaymentBroadcaster({
      db: env.iso.openSeparateConnection(),
      paymentService: new PaymentIntentService(env.iso.db),
      nonceCoordinator: env.nonceCoordinator,
      signer: spySigner,
      rpc: spyRpc,
      afterSigningBeforePersistHook: async () => {
        throw new SimulatedProcessCrashError('after_signing_before_persist');
      },
    });
    await expect(
      crashWorker2.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent2.id }),
    ).rejects.toThrow(SimulatedProcessCrashError);

    expect((await env.paymentService.getPaymentIntent('tenant_pg', intent2.id)).status).toBe('signing');
    expect(signCalls).toBe(2); // signed once before crash
    expect(sendCalls).toBe(1); // never broadcasted

    const restartConn2 = env.iso.openSeparateConnection();
    const restartBroadcaster2 = new PaymentBroadcaster({
      db: restartConn2,
      paymentService: new PaymentIntentService(restartConn2),
      nonceCoordinator: new NonceCoordinator(),
      signer: spySigner,
      rpc: spyRpc,
    });
    const recSubmit2 = await restartBroadcaster2.recoverCrashedSubmission({
      tenantId: 'tenant_pg',
      paymentIntentId: intent2.id,
    });
    expect(recSubmit2.disposition).toBe('submitted');
    expect(recSubmit2.signingRequest!.nonce).toBe(1n); // reused leased nonce 1n, no skipped nonce!
    expect(sendCalls).toBe(2);

    // --- Crash 3: immediately before RPC broadcast (after persisting signed tx) ---
    const intent3 = await createAndApproveIntent(env.paymentService, env.tokenAddress, amount, 'crash-3');
    const crashWorker3 = new PaymentBroadcaster({
      db: env.iso.openSeparateConnection(),
      paymentService: new PaymentIntentService(env.iso.db),
      nonceCoordinator: env.nonceCoordinator,
      signer: spySigner,
      rpc: spyRpc,
      beforeBroadcastHook: async () => {
        throw new SimulatedProcessCrashError('before_broadcast');
      },
    });
    await expect(
      crashWorker3.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent3.id }),
    ).rejects.toThrow(SimulatedProcessCrashError);

    expect((await env.paymentService.getPaymentIntent('tenant_pg', intent3.id)).status).toBe('signed');
    const signsBeforeRestart3 = signCalls;

    const restartConn3 = env.iso.openSeparateConnection();
    const restartBroadcaster3 = new PaymentBroadcaster({
      db: restartConn3,
      paymentService: new PaymentIntentService(restartConn3),
      nonceCoordinator: new NonceCoordinator(),
      signer: spySigner,
      rpc: spyRpc,
    });
    const recSubmit3 = await restartBroadcaster3.recoverCrashedSubmission({
      tenantId: 'tenant_pg',
      paymentIntentId: intent3.id,
    });
    expect(recSubmit3.disposition).toBe('submitted');
    expect(recSubmit3.signingRequest!.nonce).toBe(2n);
    // Critical: did NOT re-invoke external signer on restart!
    expect(signCalls).toBe(signsBeforeRestart3);
    expect(sendCalls).toBe(3);

    // --- Crash 4: after RPC acceptance, before DB records 'submitted' ---
    const intent4 = await createAndApproveIntent(env.paymentService, env.tokenAddress, amount, 'crash-4');
    const crashWorker4 = new PaymentBroadcaster({
      db: env.iso.openSeparateConnection(),
      paymentService: new PaymentIntentService(env.iso.db),
      nonceCoordinator: env.nonceCoordinator,
      signer: spySigner,
      rpc: spyRpc,
      afterRpcAcceptBeforeDbHook: async () => {
        throw new SimulatedProcessCrashError('after_rpc_accept_before_db');
      },
    });
    await expect(
      crashWorker4.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent4.id }),
    ).rejects.toThrow(SimulatedProcessCrashError);

    expect((await env.paymentService.getPaymentIntent('tenant_pg', intent4.id)).status).toBe('signed');
    const sendsBeforeRestart4 = sendCalls; // 4 (RPC ALREADY accepted tx!)
    const signsBeforeRestart4 = signCalls;

    const restartConn4 = env.iso.openSeparateConnection();
    const restartBroadcaster4 = new PaymentBroadcaster({
      db: restartConn4,
      paymentService: new PaymentIntentService(restartConn4),
      nonceCoordinator: new NonceCoordinator(),
      signer: spySigner,
      rpc: spyRpc,
    });
    const recSubmit4 = await restartBroadcaster4.recoverCrashedSubmission({
      tenantId: 'tenant_pg',
      paymentIntentId: intent4.id,
    });
    expect(recSubmit4.disposition).toBe('submitted');
    expect(recSubmit4.replayed).toBe(true);
    expect(recSubmit4.signingRequest!.nonce).toBe(3n);
    // Critical: neither re-signed NOR re-broadcasted to RPC!
    expect(signCalls).toBe(signsBeforeRestart4);
    expect(sendCalls).toBe(sendsBeforeRestart4);

    // Reconcile all 4 recovered intents to finality
    const recovery = new BroadcastRecoveryService(
      env.iso.db,
      env.paymentService,
      env.ledgerService,
      env.nonceCoordinator,
      env.rpc,
    );
    for (const id of [intent1.id, intent2.id, intent3.id, intent4.id]) {
      const rec = await recovery.reconcilePaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: id });
      expect(rec.intent.status).toBe('finalized');
    }

    // Recipient balance equals exact sum of 4 transfers (zero duplicates)
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(4n * amount);

    const balance = await env.ledgerService.getAccountBalance(
      'tenant_pg',
      env.accounts.walletAssetAccount.id,
    );
    expect(balance.finalizedBalance).toBe(env.initialSupply - 4n * amount);
    expect(balance.provisionalDelta).toBe(0n);

    const audit = await env.ledgerService.verifyAllEntriesBalanced('tenant_pg');
    expect(audit.unbalancedEntryIds).toEqual([]);
  });

  it('handles fee-bumped replacement and canonical race where earlier attempt mines first', async () => {
    const env = await setupEnv(cluster, openDbs, { autoMine: false, finalityConfirmations: 1 });
    const broadcaster = new PaymentBroadcaster({
      db: env.iso.db,
      paymentService: env.paymentService,
      nonceCoordinator: env.nonceCoordinator,
      signer: env.signer,
      rpc: env.rpc,
    });
    const recovery = new BroadcastRecoveryService(
      env.iso.db,
      env.paymentService,
      env.ledgerService,
      env.nonceCoordinator,
      env.rpc,
    );

    // Scenario A: replacement attempt 2 mines and settles; attempt 1 marked replaced
    const intentA = await createAndApproveIntent(env.paymentService, env.tokenAddress, 15_000_000n, 'rep-a');
    const subA = await broadcaster.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intentA.id });
    const repA = await broadcaster.replacePaymentTransaction({
      tenantId: 'tenant_pg',
      paymentIntentId: intentA.id,
      newMaxFeePerGasWei: 40_000_000_000n,
      newMaxPriorityFeePerGasWei: 4_000_000_000n,
    });
    expect(repA.signingRequest!.nonce).toBe(subA.signingRequest!.nonce);
    expect(repA.signingRequest!.txHash).not.toBe(subA.signingRequest!.txHash);

    await env.chain.mineBlocks(1);
    const recA = await recovery.reconcilePaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intentA.id });
    expect(recA.intent.status).toBe('finalized');

    const attemptsA = await env.iso.db.query<{ attempt_number: number; status: string }>(
      `SELECT attempt_number, status FROM broadcast_attempts WHERE payment_intent_id = $1 ORDER BY attempt_number ASC`,
      [intentA.id],
    );
    expect(attemptsA.rows).toEqual([
      { attempt_number: 1, status: 'replaced' },
      { attempt_number: 2, status: 'finalized' },
    ]);

    // Scenario B: replacement attempted right as earlier attempt 1 mined on-chain; reconcile picks winning attempt 1 cleanly
    const intentB = await createAndApproveIntent(env.paymentService, env.tokenAddress, 5_000_000n, 'rep-b');
    const subB = await broadcaster.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intentB.id });
    await env.chain.mineBlocks(1);
    const repB = await broadcaster.replacePaymentTransaction({
      tenantId: 'tenant_pg',
      paymentIntentId: intentB.id,
      newMaxFeePerGasWei: 50_000_000_000n,
      newMaxPriorityFeePerGasWei: 5_000_000_000n,
    });
    expect(repB.disposition).toBe('broadcast_uncertain');
    const recB = await recovery.reconcilePaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intentB.id });
    expect(recB.intent.status).toBe('finalized');
    expect(recB.winningAttempt!.txHash).toBe(subB.signingRequest!.txHash);

    const attemptsB = await env.iso.db.query<{ attempt_number: number; status: string }>(
      `SELECT attempt_number, status FROM broadcast_attempts WHERE payment_intent_id = $1 ORDER BY attempt_number ASC`,
      [intentB.id],
    );
    expect(attemptsB.rows).toEqual([
      { attempt_number: 1, status: 'finalized' },
      { attempt_number: 2, status: 'replaced' },
    ]);

    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(20_000_000n);
  });

  it('reverses provisional ledger entries on reorg AND handles later reinclusion of the same tx on canonical fork to finality', async () => {
    const env = await setupEnv(cluster, openDbs, { autoMine: false, finalityConfirmations: 3 });
    const amount = 25_000_000n;

    const broadcaster = new PaymentBroadcaster({
      db: env.iso.db,
      paymentService: env.paymentService,
      nonceCoordinator: env.nonceCoordinator,
      signer: env.signer,
      rpc: env.rpc,
    });
    const recovery = new BroadcastRecoveryService(
      env.iso.db,
      env.paymentService,
      env.ledgerService,
      env.nonceCoordinator,
      env.rpc,
    );

    const intent = await createAndApproveIntent(env.paymentService, env.tokenAddress, amount, 'reorg-reinclusion-1');

    // Snapshot clean chain state BEFORE tx inclusion
    const preInclusionSnapshot = await env.chain.snapshot();

    const submitRes = await broadcaster.submitPaymentIntent({
      tenantId: 'tenant_pg',
      paymentIntentId: intent.id,
    });
    const txHash = submitRes.signingRequest!.txHash;

    // 1. Included in orphaned block A (1 confirmation < 3 finalityConfirmations)
    await env.chain.mineBlocks(1);
    const incA = await recovery.reconcilePaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent.id });
    expect(incA.outcome).toBe('reconciled_included_provisional');
    expect(incA.intent.status).toBe('included');
    const blockHashA = incA.winningAttempt!.blockHash!;
    expect(blockHashA).toBeTruthy();

    const balAtIncA = await env.ledgerService.getAccountBalance('tenant_pg', env.accounts.walletAssetAccount.id);
    expect(balAtIncA.finalizedBalance).toBe(env.initialSupply);
    expect(balAtIncA.provisionalDelta).toBe(-amount);
    expect(balAtIncA.provisionalBalance).toBe(env.initialSupply - amount);

    // 2. Chain reorg! Orphan block A drops out of canonical chain
    const reverted = await env.chain.revert(preInclusionSnapshot);
    expect(reverted).toBe(true);

    const reorgRes = await recovery.reconcilePaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent.id });
    expect(reorgRes.outcome).toBe('reorg_detected_compensated');
    expect(reorgRes.intent.status).toBe('reorged');

    // Provisional balance is fully restored by compensating reversal; finalized never moved
    const balAfterReorg = await env.ledgerService.getAccountBalance('tenant_pg', env.accounts.walletAssetAccount.id);
    expect(balAfterReorg.finalizedBalance).toBe(env.initialSupply);
    expect(balAfterReorg.provisionalDelta).toBe(0n);
    expect(balAfterReorg.provisionalBalance).toBe(env.initialSupply);

    // 3. Canonical fork advances by 1 empty block, then re-includes the EXACT SAME persisted txHash!
    await env.chain.mineBlocks(1);
    const rebroadcastRes = await recovery.reconcilePaymentIntent({
      tenantId: 'tenant_pg',
      paymentIntentId: intent.id,
    });
    expect(rebroadcastRes.outcome).toBe('rebroadcasted_exact_signed_tx');
    expect(rebroadcastRes.intent.status).toBe('submitted');

    // Mine canonical block B containing txHash
    await env.chain.mineBlocks(1);
    const incB = await recovery.reconcilePaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent.id });
    expect(incB.outcome).toBe('reconciled_included_provisional');
    expect(incB.intent.status).toBe('included');
    const blockHashB = incB.winningAttempt!.blockHash!;
    expect(blockHashB).not.toBe(blockHashA);

    // Provisional hold applies cleanly again on canonical block B!
    const balAtIncB = await env.ledgerService.getAccountBalance('tenant_pg', env.accounts.walletAssetAccount.id);
    expect(balAtIncB.finalizedBalance).toBe(env.initialSupply);
    expect(balAtIncB.provisionalDelta).toBe(-amount);
    expect(balAtIncB.provisionalBalance).toBe(env.initialSupply - amount);

    // 4. Mine 2 more blocks (confirmations = 3) -> reaches finality!
    await env.chain.mineBlocks(2);
    const finRes = await recovery.reconcilePaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intent.id });
    expect(finRes.outcome).toBe('reconciled_finalized');
    expect(finRes.intent.status).toBe('finalized');

    const balFinal = await env.ledgerService.getAccountBalance('tenant_pg', env.accounts.walletAssetAccount.id);
    expect(balFinal.finalizedBalance).toBe(env.initialSupply - amount);
    expect(balFinal.provisionalDelta).toBe(0n);
    expect(balFinal.provisionalBalance).toBe(env.initialSupply - amount);

    // Exact on-chain ERC-20 transfer happened once
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(amount);

    // Verify full audit trail: 1 funding + 2 provisional holds (blockA, blockB) + 2 reversals + 1 finalized = 6 entries, all balanced!
    const entries = await env.iso.db.query<{
      posting_tier: string;
      reverses_entry_id: string | null;
      idempotency_key: string;
    }>(
      `SELECT posting_tier, reverses_entry_id, idempotency_key
       FROM journal_entries WHERE tenant_id = 'tenant_pg' ORDER BY created_at ASC`,
    );
    expect(entries.rows).toHaveLength(6);
    expect(entries.rows.some((r) => r.idempotency_key === `provisional-include:${intent.id}:${txHash}:${blockHashA}`)).toBe(true);
    expect(entries.rows.some((r) => r.idempotency_key === `provisional-include:${intent.id}:${txHash}:${blockHashB}`)).toBe(true);
    expect(entries.rows.filter((r) => r.reverses_entry_id !== null)).toHaveLength(2);

    const audit = await env.ledgerService.verifyAllEntriesBalanced('tenant_pg');
    expect(audit.totalEntries).toBe(6);
    expect(audit.unbalancedEntryIds).toEqual([]);
  });
});
