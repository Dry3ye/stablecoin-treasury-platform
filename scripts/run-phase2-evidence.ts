import { performance } from 'node:perf_hooks';
import type { EvmAddress } from '@stp/contracts';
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
  PgliteDatabaseClient,
  runMigrations,
  type DatabaseClient,
} from '@stp/treasury';
import { TreasuryWorker, WorkerJobQueue } from '@stp/worker';
import { createTreasuryApiServer } from '@stp/api';
import {
  startRealPostgresCluster,
  type IsolatedPostgresDatabase,
  type RealPostgresCluster,
} from '../tests/helpers/postgres-harness.js';

const DEPLOYER_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const TREASURY_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const TREASURY_ADDRESS = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as EvmAddress;
const RECIPIENT_ADDRESS = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as EvmAddress;

async function httpJson(url: string, init: RequestInit = {}) {
  const res = await fetch(url, init);
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, body };
}

async function main() {
  const useRealPostgres =
    process.argv.includes('--postgres') ||
    process.env.PHASE2_EVIDENCE_DB === 'postgres' ||
    Boolean(process.env.DATABASE_URL?.trim());

  let db: DatabaseClient;
  let pgCluster: RealPostgresCluster | null = null;
  let pgIso: IsolatedPostgresDatabase | null = null;
  let databaseEngine: 'pglite' | 'postgresql-embedded' | 'postgresql-external' = 'pglite';

  if (useRealPostgres) {
    pgCluster = await startRealPostgresCluster();
    pgIso = await pgCluster.createIsolatedDatabase({ migrate: true });
    db = pgIso.db;
    databaseEngine = pgCluster.mode === 'external_postgres' ? 'postgresql-external' : 'postgresql-embedded';
  } else {
    const pglite = await PgliteDatabaseClient.create();
    await runMigrations(pglite);
    db = pglite;
  }

  const versionRes = await db.query<{ version: string }>(`SELECT version() AS version`);
  const postgresVersion = versionRes.rows[0]?.version ?? 'unknown';

  const chain = await LocalEvmChain.start({
    chainId: 31337,
    autoMine: false,
    fundedAccounts: [
      { address: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', balanceWei: 100n * 10n ** 18n },
      { address: TREASURY_ADDRESS, balanceWei: 100n * 10n ** 18n },
    ],
  });

  const initialSupply = 1_000_000_000n;
  const paymentAmount = 125_500_000n;
  const { tokenAddress } = await chain.deployMockUsdc({
    deployerPrivateKey: DEPLOYER_KEY,
    initialHolder: TREASURY_ADDRESS,
    initialSupply,
  });

  const rpc = new EdrEvmRpcAdapter(chain);
  const signer = new LocalTestExternalSigner({ signer_phase2: TREASURY_KEY });
  const authService = new AuthService(db);
  const paymentService = new PaymentIntentService(db);
  const ledgerService = new LedgerService(db);
  const nonceCoordinator = new NonceCoordinator();
  const jobQueue = new WorkerJobQueue(db);

  const wallet = await paymentService.registerWallet({
    id: 'wal_phase2_eval',
    tenantId: 'tenant_phase2',
    label: 'Phase 2 Evaluation Treasury',
    address: TREASURY_ADDRESS,
    signerKeyId: 'signer_phase2',
  });
  await paymentService.registerSupportedAsset({
    tenantId: 'tenant_phase2',
    chainId: 31337,
    tokenAddress,
    symbol: 'MUSDC',
    name: 'Mock USDC',
    decimals: 6,
    finalityConfirmations: 3,
  });

  const accounts = await ledgerService.ensureStandardWalletAccounts({
    tenantId: 'tenant_phase2',
    walletId: wallet.id,
    chainId: 31337,
    tokenAddress,
  });
  await ledgerService.postJournalEntry({
    tenantId: 'tenant_phase2',
    chainId: 31337,
    tokenAddress,
    postingTier: 'finalized',
    referenceType: 'funding',
    referenceId: 'phase2_eval_init',
    description: 'Initial MockUSDC balance for Phase 2 HTTP/worker run',
    idempotencyKey: 'phase2-eval-init-001',
    lines: [
      { accountId: accounts.walletAssetAccount.id, chainId: 31337, tokenAddress, side: 'debit', amount: initialSupply },
      { accountId: accounts.capitalAccount.id, chainId: 31337, tokenAddress, side: 'credit', amount: initialSupply },
    ],
  });

  const broadcaster = new PaymentBroadcaster({
    db,
    paymentService,
    nonceCoordinator,
    signer,
    rpc,
  });
  const recovery = new BroadcastRecoveryService(db, paymentService, ledgerService, nonceCoordinator, rpc);

  const api = await createTreasuryApiServer({
    db,
    authService,
    paymentService,
    ledgerService,
    jobQueue,
    broadcaster,
    host: '127.0.0.1',
    port: 0,
  });

  const worker = new TreasuryWorker({
    queue: jobQueue,
    paymentService,
    broadcaster,
    recovery,
    reconcilePollDelayMs: 5,
  });

  try {
    const startMs = performance.now();

    const creator = await authService.issueApiKey({
      tenantId: 'tenant_phase2',
      actorId: 'operator_1',
      actorType: 'human',
      roles: ['payment:create', 'payment:read', 'balance:read'],
      label: 'Phase 2 Creator',
    });
    const approver = await authService.issueApiKey({
      tenantId: 'tenant_phase2',
      actorId: 'approver_1',
      actorType: 'human',
      roles: ['payment:approve', 'payment:read', 'balance:read'],
      label: 'Phase 2 Approver',
    });
    const submitter = await authService.issueApiKey({
      tenantId: 'tenant_phase2',
      actorId: 'dispatcher_service',
      actorType: 'service',
      roles: ['payment:submit', 'payment:read'],
      label: 'Phase 2 Submitter Service',
    });

    // Unauthorized access sanity check
    const unauthRes = await httpJson(`${api.baseUrl}/v1/balances`);
    if (unauthRes.status !== 401) {
      throw new Error(`Expected 401 on unauthenticated request, got ${unauthRes.status}`);
    }

    // 1. Create via HTTP
    const createRes = await httpJson(`${api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${creator.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'eval-p2-create-1',
      },
      body: JSON.stringify({
        walletId: wallet.id,
        chainId: 31337,
        tokenAddress,
        recipient: RECIPIENT_ADDRESS,
        amount: paymentAmount.toString(),
        feePolicy: {
          maxFeePerGasWei: '20000000000',
          maxPriorityFeePerGasWei: '2000000000',
          gasLimit: '120000',
        },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    if (createRes.status !== 201) {
      throw new Error(`Expected 201 on create, got ${createRes.status}`);
    }
    const createdIntent = createRes.body.data.intent;

    // 2. Creator self-approve attempt rejected
    const forbiddenApprove = await httpJson(
      `${api.baseUrl}/v1/payment-intents/${createdIntent.id}/approve`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${creator.token}`,
          'content-type': 'application/json',
          'idempotency-key': 'eval-p2-self-apr',
        },
        body: JSON.stringify({
          expectedPayloadDigest: createdIntent.payloadDigest,
          expectedVersion: createdIntent.version,
        }),
      },
    );
    if (forbiddenApprove.status !== 403) {
      throw new Error(`Expected 403 on creator approve attempt, got ${forbiddenApprove.status}`);
    }

    // 3. Independent approve via HTTP
    const approveRes = await httpJson(`${api.baseUrl}/v1/payment-intents/${createdIntent.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${approver.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'eval-p2-approve-1',
      },
      body: JSON.stringify({
        expectedPayloadDigest: createdIntent.payloadDigest,
        expectedVersion: createdIntent.version,
      }),
    });
    if (approveRes.status !== 200) {
      throw new Error(`Expected 200 on independent approve, got ${approveRes.status}`);
    }

    // 4. Queued submit via HTTP -> 202 Accepted
    const submitRes = await httpJson(`${api.baseUrl}/v1/payment-intents/${createdIntent.id}/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${submitter.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'eval-p2-submit-1',
      },
      body: '{}',
    });
    if (submitRes.status !== 202 || !submitRes.body.data.queued) {
      throw new Error(`Expected 202 queued on submit, got ${submitRes.status}`);
    }

    // 5. Worker executes submission, inclusion (1 conf), and finalization (3 conf)
    await worker.processOnce();
    await chain.mineBlocks(1);
    await worker.processOnce();

    const incIntentRes = await httpJson(`${api.baseUrl}/v1/payment-intents/${createdIntent.id}`, {
      headers: { authorization: `Bearer ${creator.token}` },
    });
    const incBalancesRes = await httpJson(`${api.baseUrl}/v1/balances?walletId=${wallet.id}`, {
      headers: { authorization: `Bearer ${creator.token}` },
    });

    await chain.mineBlocks(2);
    await worker.processOnce();

    const finIntentRes = await httpJson(`${api.baseUrl}/v1/payment-intents/${createdIntent.id}`, {
      headers: { authorization: `Bearer ${creator.token}` },
    });
    const finBalancesRes = await httpJson(`${api.baseUrl}/v1/balances?walletId=${wallet.id}`, {
      headers: { authorization: `Bearer ${approver.token}` },
    });

    const onChainTreasury = await rpc.readErc20Balance(tokenAddress, TREASURY_ADDRESS);
    const onChainRecipient = await rpc.readErc20Balance(tokenAddress, RECIPIENT_ADDRESS);
    const ledgerAudit = await ledgerService.verifyAllEntriesBalanced('tenant_phase2');
    const walletBal = finBalancesRes.body.data.balances[0];
    const unexplainedDelta = onChainTreasury - BigInt(walletBal.finalizedBalance);

    const report = {
      evaluatedAt: new Date().toISOString(),
      phase: 2,
      environment: {
        chainId: 31337,
        tokenAddress,
        tokenSymbol: 'MUSDC',
        finalityConfirmations: 3,
        databaseDialect: db.dialect,
        databaseEngine,
        postgresVersion,
        liveNetworksEnabled: false,
      },
      workflowChecks: {
        unauthenticatedRejectedStatus: unauthRes.status,
        creatorSelfApproveRejectedStatus: forbiddenApprove.status,
        createdStatus: createdIntent.status,
        approvedStatus: approveRes.body.data.intent.status,
        queuedSubmitStatus: submitRes.status,
        provisionalInclusionStatus: incIntentRes.body.data.intent.status,
        provisionalBalanceAtInclusion: incBalancesRes.body.data.balances[0].provisionalBalance,
        finalizedBalanceAtInclusion: incBalancesRes.body.data.balances[0].finalizedBalance,
        finalStatus: finIntentRes.body.data.intent.status,
        workerJobsCompleted: finIntentRes.body.data.workerJobs.filter((j: any) => j.status === 'completed').length,
      },
      summary: {
        durationMs: Number((performance.now() - startMs).toFixed(2)),
        onChainTreasuryClosingBaseUnits: onChainTreasury.toString(),
        onChainRecipientReceivedBaseUnits: onChainRecipient.toString(),
        apiLedgerFinalizedClosingBaseUnits: walletBal.finalizedBalance,
        apiLedgerProvisionalClosingBaseUnits: walletBal.provisionalBalance,
        unbalancedJournalEntryCount: ledgerAudit.unbalancedEntryIds.length,
        totalJournalEntriesPosted: ledgerAudit.totalEntries,
        unexplainedDifferenceBaseUnits: unexplainedDelta.toString(),
      },
    };

    console.log(JSON.stringify(report, null, 2));

    if (
      incIntentRes.body.data.intent.status !== 'included' ||
      finIntentRes.body.data.intent.status !== 'finalized' ||
      onChainRecipient !== paymentAmount ||
      unexplainedDelta !== 0n ||
      ledgerAudit.unbalancedEntryIds.length > 0
    ) {
      process.exitCode = 1;
    }
  } finally {
    await worker.stop();
    await api.close();
    if (pgCluster) {
      await pgIso?.close();
      await pgCluster.stop();
    } else {
      await db.close();
    }
  }
}

await main();
