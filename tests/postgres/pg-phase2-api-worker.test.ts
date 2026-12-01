import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { EvmAddress, EvmRpcAdapter } from '@stp/contracts';
import {
  AuthService,
  BroadcastRecoveryService,
  EdrEvmRpcAdapter,
  LedgerService,
  LocalEvmChain,
  LocalTestExternalSigner,
  NonceCoordinator,
  PaymentBroadcaster,
  PaymentIntentService,
  type PgDatabaseClient,
} from '@stp/treasury';
import {
  SimulatedWorkerTerminationError,
  TreasuryWorker,
  WorkerJobQueue,
} from '@stp/worker';
import { createTreasuryApiServer, type RunningTreasuryApiServer } from '@stp/api';
import {
  startRealPostgresCluster,
  type IsolatedPostgresDatabase,
  type RealPostgresCluster,
} from '../helpers/postgres-harness.js';
import { expireWorkerLease } from '../helpers/worker-lease.js';

const DEPLOYER_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const TREASURY_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const TREASURY_ADDRESS = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as EvmAddress;
const RECIPIENT_A = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as EvmAddress;
const RECIPIENT_B = '0x90f79bf6eb2c4f870365e785982e1f101e93b906' as EvmAddress;

async function jsonFetch(url: string, init: RequestInit = {}) {
  const res = await fetch(url, init);
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, headers: res.headers, body };
}

function makeWorkerStack(
  db: PgDatabaseClient,
  rpc: EvmRpcAdapter,
  signer: LocalTestExternalSigner,
  opts: {
    workerId: string;
    leaseDurationMs?: number;
    pollIntervalMs?: number;
    reconcilePollDelayMs?: number;
    baseRetryDelayMs?: number;
    broadcasterHooks?: Partial<ConstructorParameters<typeof PaymentBroadcaster>[0]>;
    workerHooks?: Partial<ConstructorParameters<typeof TreasuryWorker>[0]>;
  },
) {
  const paymentService = new PaymentIntentService(db);
  const ledgerService = new LedgerService(db);
  const nonceCoordinator = new NonceCoordinator();
  const queue = new WorkerJobQueue(db);
  const broadcaster = new PaymentBroadcaster({
    db,
    paymentService,
    nonceCoordinator,
    signer,
    rpc,
    ...opts.broadcasterHooks,
  });
  const recovery = new BroadcastRecoveryService(db, paymentService, ledgerService, nonceCoordinator, rpc);
  return new TreasuryWorker({
    workerId: opts.workerId,
    queue,
    paymentService,
    broadcaster,
    recovery,
    leaseDurationMs: opts.leaseDurationMs ?? 30_000,
    pollIntervalMs: opts.pollIntervalMs ?? 10,
    reconcilePollDelayMs: opts.reconcilePollDelayMs ?? 10,
    baseRetryDelayMs: opts.baseRetryDelayMs ?? 10,
    ...opts.workerHooks,
  });
}

describe('Real PostgreSQL 16: Phase 2 HTTP API, multi-connection workers, and crash recovery', () => {
  let cluster: RealPostgresCluster;
  const openDbs: IsolatedPostgresDatabase[] = [];
  const openServers: RunningTreasuryApiServer[] = [];

  beforeAll(async () => {
    cluster = await startRealPostgresCluster();
  });

  afterEach(async () => {
    while (openServers.length > 0) {
      await openServers.pop()!.close();
    }
    while (openDbs.length > 0) {
      await openDbs.pop()!.close();
    }
  });

  afterAll(async () => {
    await cluster.stop();
  });

  async function setupPgPhase2(options: {
    autoMine?: boolean;
    finalityConfirmations?: number;
    rpcOverride?: (base: EdrEvmRpcAdapter) => EvmRpcAdapter;
  } = {}) {
    const iso = await cluster.createIsolatedDatabase({ migrate: true });
    openDbs.push(iso);

    const apiDb = iso.openSeparateConnection();
    const workerADb = iso.openSeparateConnection();
    const workerBDb = iso.openSeparateConnection();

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

    const baseRpc = new EdrEvmRpcAdapter(chain);
    const rpc: EvmRpcAdapter = options.rpcOverride ? options.rpcOverride(baseRpc) : baseRpc;
    const signer = new LocalTestExternalSigner({ signer_pg_p2: TREASURY_KEY });

    const authService = new AuthService(apiDb);
    const paymentService = new PaymentIntentService(apiDb);
    const ledgerService = new LedgerService(apiDb);
    const nonceCoordinator = new NonceCoordinator();
    const jobQueue = new WorkerJobQueue(apiDb);

    const wallet = await paymentService.registerWallet({
      id: 'wal_pg_p2',
      tenantId: 'tenant_pg',
      label: 'PG Phase 2 Treasury',
      address: TREASURY_ADDRESS,
      signerKeyId: 'signer_pg_p2',
    });
    await paymentService.registerSupportedAsset({
      tenantId: 'tenant_pg',
      chainId: 31337,
      tokenAddress,
      symbol: 'MUSDC',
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
      referenceId: 'pg_p2_init',
      description: 'Initial PG treasury balance',
      idempotencyKey: 'pg-p2-init-fund',
      lines: [
        { accountId: accounts.walletAssetAccount.id, chainId: 31337, tokenAddress, side: 'debit', amount: initialSupply },
        { accountId: accounts.capitalAccount.id, chainId: 31337, tokenAddress, side: 'credit', amount: initialSupply },
      ],
    });

    const apiBroadcaster = new PaymentBroadcaster({
      db: apiDb,
      paymentService,
      nonceCoordinator,
      signer,
      rpc,
    });

    const api = await createTreasuryApiServer({
      db: apiDb,
      authService,
      paymentService,
      ledgerService,
      jobQueue,
      broadcaster: apiBroadcaster,
      host: '127.0.0.1',
      port: 0,
    });
    openServers.push(api);

    const creator = await authService.issueApiKey({
      tenantId: 'tenant_pg',
      actorId: 'alice_creator',
      actorType: 'human',
      roles: ['payment:create', 'payment:read', 'balance:read'],
      label: 'Alice',
    });
    const approver = await authService.issueApiKey({
      tenantId: 'tenant_pg',
      actorId: 'bob_approver',
      actorType: 'human',
      roles: ['payment:approve', 'payment:read', 'balance:read'],
      label: 'Bob',
    });
    const submitter = await authService.issueApiKey({
      tenantId: 'tenant_pg',
      actorId: 'svc_submitter',
      actorType: 'service',
      roles: ['payment:submit', 'payment:read'],
      label: 'Submitter Service',
    });
    const betaUser = await authService.issueApiKey({
      tenantId: 'tenant_beta',
      actorId: 'beta_user',
      actorType: 'human',
      roles: ['payment:create', 'payment:approve', 'payment:submit', 'payment:read', 'balance:read'],
      label: 'Beta User',
    });

    return {
      iso,
      apiDb,
      workerADb,
      workerBDb,
      chain,
      tokenAddress,
      initialSupply,
      wallet,
      rpc,
      signer,
      authService,
      paymentService,
      ledgerService,
      jobQueue,
      api,
      tokens: {
        creator: creator.token,
        approver: approver.token,
        submitter: submitter.token,
        betaUser: betaUser.token,
      },
    };
  }

  it('completes HTTP create -> independent approve -> queued submit -> inclusion -> finalization and validates auth/idempotency on real PostgreSQL 16', async () => {
    const env = await setupPgPhase2({ autoMine: false, finalityConfirmations: 3 });

    // Verify unauthorized and cross-tenant boundaries
    expect((await jsonFetch(`${env.api.baseUrl}/v1/balances`)).status).toBe(401);

    const createRes = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'pg-http-create-1',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '150000000',
        feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    expect(createRes.status).toBe(201);
    const intent = createRes.body.data.intent;

    // Duplicate create with conflicting amount -> 409
    const drift = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'pg-http-create-1',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '999000000',
        feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
        expiresAt: intent.expiresAt,
      }),
    });
    expect(drift.status).toBe(409);

    // Cross-tenant GET -> 404
    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}`, {
          headers: { authorization: `Bearer ${env.tokens.betaUser}` },
        })
      ).status,
    ).toBe(404);

    // Creator cannot approve -> 403
    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.tokens.creator}`,
            'content-type': 'application/json',
            'idempotency-key': 'pg-deny-apr',
          },
          body: JSON.stringify({
            expectedPayloadDigest: intent.payloadDigest,
            expectedVersion: intent.version,
          }),
        })
      ).status,
    ).toBe(403);

    // Independent approver approves
    const approveRes = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.approver}`,
        'content-type': 'application/json',
        'idempotency-key': 'pg-http-approve-1',
      },
      body: JSON.stringify({
        expectedPayloadDigest: intent.payloadDigest,
        expectedVersion: intent.version,
      }),
    });
    expect(approveRes.status).toBe(200);

    // Duplicate concurrent submit -> 1 queued job only
    const [sub1, sub2] = await Promise.all([
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.submitter}`,
          'content-type': 'application/json',
          'idempotency-key': 'pg-http-submit-1',
        },
        body: '{}',
      }),
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.submitter}`,
          'content-type': 'application/json',
          'idempotency-key': 'pg-http-submit-1',
        },
        body: '{}',
      }),
    ]);
    expect([sub1.status, sub2.status].sort()).toEqual([200, 202]);
    expect(sub1.body.data.job.id).toBe(sub2.body.data.job.id);

    // Verify transactional outbox recorded queued job in same commit
    const outboxQueued = await env.apiDb.query<{ event_type: string }>(
      `SELECT event_type FROM outbox_events WHERE tenant_id = 'tenant_pg' AND aggregate_id = $1 AND event_type = 'payment_intent.submission_queued'`,
      [intent.id],
    );
    expect(outboxQueued.rowCount).toBe(1);

    const worker = makeWorkerStack(env.workerADb, env.rpc, env.signer, {
      workerId: 'pg_worker_a',
      reconcilePollDelayMs: 0,
    });

    // Submit -> mine 1 block -> provisional inclusion
    expect((await worker.processOnce()).outcome).toBe('submission_completed');
    await env.chain.mineBlocks(1);
    expect((await worker.processOnce()).outcome).toBe('reconcile_rescheduled');

    const incBal = await jsonFetch(`${env.api.baseUrl}/v1/balances?walletId=${env.wallet.id}`, {
      headers: { authorization: `Bearer ${env.tokens.creator}` },
    });
    expect(incBal.body.data.balances[0].finalizedBalance).toBe('1000000000');
    expect(incBal.body.data.balances[0].provisionalDelta).toBe('-150000000');
    expect(incBal.body.data.balances[0].provisionalBalance).toBe('850000000');

    // Mine 2 more blocks -> finalized
    await env.chain.mineBlocks(2);
    expect((await worker.processOnce()).outcome).toBe('reconcile_terminal');

    const finStatus = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}`, {
      headers: { authorization: `Bearer ${env.tokens.creator}` },
    });
    expect(finStatus.body.data.intent.status).toBe('finalized');

    const finBal = await jsonFetch(`${env.api.baseUrl}/v1/balances?walletId=${env.wallet.id}`, {
      headers: { authorization: `Bearer ${env.tokens.approver}` },
    });
    expect(finBal.body.data.balances[0].finalizedBalance).toBe('850000000');
    expect(finBal.body.data.balances[0].provisionalDelta).toBe('0');
    expect(finBal.body.data.balances[0].provisionalBalance).toBe('850000000');

    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(150_000_000n);
    const audit = await env.ledgerService.verifyAllEntriesBalanced('tenant_pg');
    expect(audit.unbalancedEntryIds).toEqual([]);
  });

  it('executes concurrent workers over separate PostgreSQL TCP pools and recovers cleanly across worker crashes', async () => {
    const env = await setupPgPhase2({ autoMine: true, finalityConfirmations: 1 });
    const amount = 20_000_000n;

    async function queuePayment(key: string, recipient: EvmAddress) {
      const c = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.creator}`,
          'content-type': 'application/json',
          'idempotency-key': `pg-wk-c-${key}`,
        },
        body: JSON.stringify({
          walletId: env.wallet.id,
          chainId: 31337,
          tokenAddress: env.tokenAddress,
          recipient,
          amount: amount.toString(),
          feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      });
      const intent = c.body.data.intent;
      await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.approver}`,
          'content-type': 'application/json',
          'idempotency-key': `pg-wk-a-${key}`,
        },
        body: JSON.stringify({ expectedPayloadDigest: intent.payloadDigest, expectedVersion: intent.version }),
      });
      const s = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.submitter}`,
          'content-type': 'application/json',
          'idempotency-key': `pg-wk-s-${key}`,
        },
        body: '{}',
      });
      return { intentId: intent.id as string, jobId: s.body.data.job.id as string };
    }

    // 1. Concurrent workers over separate TCP pools processing 4 queued payments simultaneously
    const batch = await Promise.all([
      queuePayment('b1', RECIPIENT_A),
      queuePayment('b2', RECIPIENT_A),
      queuePayment('b3', RECIPIENT_B),
      queuePayment('b4', RECIPIENT_B),
    ]);

    const workerA = makeWorkerStack(env.workerADb, env.rpc, env.signer, {
      workerId: 'pg_conc_a',
      pollIntervalMs: 5,
      reconcilePollDelayMs: 5,
    });
    const workerB = makeWorkerStack(env.workerBDb, env.rpc, env.signer, {
      workerId: 'pg_conc_b',
      pollIntervalMs: 5,
      reconcilePollDelayMs: 5,
    });

    workerA.start();
    workerB.start();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const done = await Promise.all(
        batch.map(async (item) => {
          const r = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${item.intentId}`, {
            headers: { authorization: `Bearer ${env.tokens.creator}` },
          });
          return r.body.data.intent.status === 'finalized';
        }),
      );
      if (done.every(Boolean)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await workerA.stop();
    await workerB.stop();

    for (const item of batch) {
      const r = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${item.intentId}`, {
        headers: { authorization: `Bearer ${env.tokens.creator}` },
      });
      expect(r.body.data.intent.status).toBe('finalized');
    }

    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(40_000_000n);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_B)).toBe(40_000_000n);

    // 2. Worker crash mid-broadcaster (beforeBroadcastHook) + Worker crash post-RPC before job completion
    const crashMid = await queuePayment('crash-mid-sign', RECIPIENT_A);
    const crashMidWorker = makeWorkerStack(env.workerADb, env.rpc, env.signer, {
      workerId: 'pg_crash_mid',
      broadcasterHooks: {
        beforeBroadcastHook: async () => {
          throw new SimulatedWorkerTerminationError('before_broadcast_in_worker');
        },
      },
    });
    await expect(crashMidWorker.processOnce()).rejects.toThrow(SimulatedWorkerTerminationError);
    expect((await env.paymentService.getPaymentIntent('tenant_pg', crashMid.intentId)).status).toBe('signed');
    expect((await env.jobQueue.getJobById('tenant_pg', crashMid.jobId))?.status).toBe('claimed');

    await expireWorkerLease(env.apiDb, crashMid.jobId, crashMidWorker.workerId);

    // Second worker crashes right AFTER broadcasting before marking job complete
    const crashPostRpcWorker = makeWorkerStack(env.workerBDb, env.rpc, env.signer, {
      workerId: 'pg_crash_post_rpc',
      workerHooks: {
        beforeCompleteSubmissionHook: async () => {
          throw new SimulatedWorkerTerminationError('after_rpc_before_job_complete');
        },
      },
    });
    await expect(crashPostRpcWorker.processOnce()).rejects.toThrow(SimulatedWorkerTerminationError);
    expect((await env.paymentService.getPaymentIntent('tenant_pg', crashMid.intentId)).status).toBe('submitted');

    await expireWorkerLease(env.apiDb, crashMid.jobId, crashPostRpcWorker.workerId);

    // Third surviving worker reclaims expired lease (attempt 3 of 3) and finishes cleanly with ZERO duplicate transfers!
    const survivorWorker = makeWorkerStack(env.workerADb, env.rpc, env.signer, {
      workerId: 'pg_survivor',
      reconcilePollDelayMs: 0,
    });
    expect((await survivorWorker.processOnce()).outcome).toBe('submission_completed');
    expect((await survivorWorker.processOnce()).outcome).toBe('reconcile_terminal');

    expect((await env.paymentService.getPaymentIntent('tenant_pg', crashMid.intentId)).status).toBe('finalized');
    // RECIPIENT_A increased by exact 1 * amount (40M -> 60M)
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(60_000_000n);

    const audit = await env.ledgerService.verifyAllEntriesBalanced('tenant_pg');
    expect(audit.unbalancedEntryIds).toEqual([]);
  });
});
