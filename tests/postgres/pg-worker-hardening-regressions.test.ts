import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, getAddress, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  SignerBoundaryError,
  normalizeEvmAddress,
  normalizeHexBytes,
  normalizeTxHash,
  type EvmAddress,
  type EvmRpcAdapter,
  type ExternalSignerAdapter,
  type HexBytes,
  type SignTransactionRequest,
  type SignTransactionResult,
} from '@stp/contracts';
import {
  AuthService,
  BroadcastRecoveryService,
  ERC20_TRANSFER_ABI,
  EdrEvmRpcAdapter,
  LedgerService,
  LocalEvmChain,
  LocalTestExternalSigner,
  NonceCoordinator,
  PaymentBroadcaster,
  PaymentIntentService,
  type PgDatabaseClient,
} from '@stp/treasury';
import { TreasuryWorker, WorkerJobQueue } from '@stp/worker';
import { createTreasuryApiServer, type RunningTreasuryApiServer } from '@stp/api';
import {
  startRealPostgresCluster,
  type IsolatedPostgresDatabase,
  type RealPostgresCluster,
} from '../helpers/postgres-harness.js';
import { expireWorkerLease } from '../helpers/worker-lease.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const DEPLOYER_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const TREASURY_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const TREASURY_ADDRESS = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as EvmAddress;
const RECIPIENT_A = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as EvmAddress;
const ATTACKER_ADDRESS = '0x90f79bf6eb2c4f870365e785982e1f101e93b906' as EvmAddress;
const FAKE_TOKEN_ADDRESS = '0x2222222222222222222222222222222222222222' as EvmAddress;

async function jsonFetch(url: string, init: RequestInit = {}) {
  const res = await fetch(url, init);
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, headers: res.headers, body };
}

function makeWorkerStack(
  db: PgDatabaseClient,
  rpc: EvmRpcAdapter,
  signer: ExternalSignerAdapter,
  opts: {
    workerId: string;
    leaseDurationMs?: number;
    heartbeatIntervalMs?: number;
    enableLeaseHeartbeat?: boolean;
    pollIntervalMs?: number;
    reconcilePollDelayMs?: number;
    baseRetryDelayMs?: number;
    maxReconcilePolls?: number;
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
  const worker = new TreasuryWorker({
    workerId: opts.workerId,
    queue,
    paymentService,
    broadcaster,
    recovery,
    leaseDurationMs: opts.leaseDurationMs ?? 30_000,
    ...(opts.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: opts.heartbeatIntervalMs } : {}),
    ...(opts.enableLeaseHeartbeat !== undefined ? { enableLeaseHeartbeat: opts.enableLeaseHeartbeat } : {}),
    pollIntervalMs: opts.pollIntervalMs ?? 10,
    reconcilePollDelayMs: opts.reconcilePollDelayMs ?? 10,
    baseRetryDelayMs: opts.baseRetryDelayMs ?? 10,
    maxReconcilePolls: opts.maxReconcilePolls ?? 100,
    ...opts.workerHooks,
  });
  return { worker, queue, paymentService, ledgerService, broadcaster, recovery };
}

function createSpyRpc(inner: EvmRpcAdapter) {
  let sendRawTxCalls = 0;
  const spy: EvmRpcAdapter = {
    getChainId: () => inner.getChainId(),
    getBlockNumber: () => inner.getBlockNumber(),
    getTransactionCount: (addr, tag) => inner.getTransactionCount(addr, tag),
    getFeeData: () => inner.getFeeData(),
    estimateGas: (tx) => inner.estimateGas(tx),
    sendRawTransaction: async (raw) => {
      sendRawTxCalls += 1;
      return inner.sendRawTransaction(raw);
    },
    getTransactionByHash: (h) => inner.getTransactionByHash(h),
    getTransactionReceipt: (h) => inner.getTransactionReceipt(h),
    readErc20Balance: (t, o) => inner.readErc20Balance(t, o),
  };
  return {
    rpc: spy,
    getSendRawTxCalls: () => sendRawTxCalls,
  };
}

describe('Real PostgreSQL 16: Worker & Signer Hardening Regressions', () => {
  let cluster: RealPostgresCluster;
  const openDbs: IsolatedPostgresDatabase[] = [];
  const openServers: RunningTreasuryApiServer[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    cluster = await startRealPostgresCluster();
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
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

  async function setupPgEnv(options: {
    autoMine?: boolean;
    finalityConfirmations?: number;
    signer?: ExternalSignerAdapter;
    rpcWrapper?: (base: EdrEvmRpcAdapter) => EvmRpcAdapter;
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
    const rpc = options.rpcWrapper ? options.rpcWrapper(baseRpc) : baseRpc;
    const signer = options.signer ?? new LocalTestExternalSigner({ signer_pg_hard: TREASURY_KEY });

    const authService = new AuthService(apiDb);
    const paymentService = new PaymentIntentService(apiDb);
    const ledgerService = new LedgerService(apiDb);
    const nonceCoordinator = new NonceCoordinator();
    const jobQueue = new WorkerJobQueue(apiDb);

    const wallet = await paymentService.registerWallet({
      id: 'wal_pg_hard',
      tenantId: 'tenant_pg',
      label: 'PG Hardened Treasury',
      address: TREASURY_ADDRESS,
      signerKeyId: 'signer_pg_hard',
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
      referenceId: 'pg_hard_init',
      description: 'Initial PG hardened treasury balance',
      idempotencyKey: 'pg-hard-init',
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
      label: 'Submitter',
    });

    async function createApproveAndQueue(key: string, amount = 25_000_000n, recipient = RECIPIENT_A) {
      const c = await jsonFetch(`${api.baseUrl}/v1/payment-intents`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${creator.token}`,
          'content-type': 'application/json',
          'idempotency-key': `hr-c-${key}`,
        },
        body: JSON.stringify({
          walletId: wallet.id,
          chainId: 31337,
          tokenAddress,
          recipient,
          amount: amount.toString(),
          feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      });
      expect(c.status).toBe(201);
      const intent = c.body.data.intent;
      const a = await jsonFetch(`${api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${approver.token}`,
          'content-type': 'application/json',
          'idempotency-key': `hr-a-${key}`,
        },
        body: JSON.stringify({ expectedPayloadDigest: intent.payloadDigest, expectedVersion: intent.version }),
      });
      expect(a.status).toBe(200);
      const s = await jsonFetch(`${api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${submitter.token}`,
          'content-type': 'application/json',
          'idempotency-key': `hr-s-${key}`,
        },
        body: '{}',
      });
      expect(s.status).toBe(202);
      return { intentId: intent.id as string, jobId: s.body.data.job.id as string };
    }

    return {
      iso,
      apiDb,
      workerADb,
      workerBDb,
      chain,
      tokenAddress,
      initialSupply,
      wallet,
      baseRpc,
      rpc,
      signer,
      paymentService,
      ledgerService,
      jobQueue,
      api,
      tokens: { creator: creator.token, approver: approver.token, submitter: submitter.token },
      createApproveAndQueue,
    };
  }

  it('supports 12+ confirmation polls on real PostgreSQL 16 without exhausting maxAttempts (maxAttempts=3)', async () => {
    let injectSingleReceiptFault = false;
    const env = await setupPgEnv({
      autoMine: false,
      finalityConfirmations: 12,
      rpcWrapper: (base) => ({
        getChainId: () => base.getChainId(),
        getBlockNumber: () => base.getBlockNumber(),
        getTransactionCount: (addr, tag) => base.getTransactionCount(addr, tag),
        getFeeData: () => base.getFeeData(),
        estimateGas: (tx) => base.estimateGas(tx),
        sendRawTransaction: (raw) => base.sendRawTransaction(raw),
        getTransactionByHash: (h) => base.getTransactionByHash(h),
        readErc20Balance: (t, o) => base.readErc20Balance(t, o),
        getTransactionReceipt: async (h) => {
          if (injectSingleReceiptFault) {
            injectSingleReceiptFault = false;
            throw new Error('Transient RPC receipt timeout');
          }
          return base.getTransactionReceipt(h);
        },
      }),
    });

    const { intentId } = await env.createApproveAndQueue('ten-plus-polls', 42_000_000n);
    const { worker, queue } = makeWorkerStack(env.workerADb, env.rpc, env.signer, {
      workerId: 'pg_poll_worker',
      reconcilePollDelayMs: 0,
      baseRetryDelayMs: 1,
      maxReconcilePolls: 30,
    });

    // Tick 1: submit tx into mempool (autoMine=false)
    const subTick = await worker.processOnce();
    expect(subTick.outcome).toBe('submission_completed');

    // Poll 1 while still in mempool (0 confirmations)
    const mempoolTick = await worker.processOnce();
    expect(mempoolTick.outcome).toBe('reconcile_rescheduled');
    expect(mempoolTick.job?.pollCount).toBe(1);
    expect(mempoolTick.job?.attemptCount).toBe(0);

    // Mine 1 block (1 confirmation) -> poll, then mine 10 more blocks one-by-one (11 more polls!)
    for (let blockConf = 1; blockConf <= 11; blockConf++) {
      await env.chain.mineBlocks(1);
      const pollTick = await worker.processOnce();
      if (pollTick.outcome !== 'reconcile_rescheduled') {
        throw new Error(
          `Unexpected outcome at blockConf=${blockConf}: ${pollTick.outcome}, code=${pollTick.job?.lastErrorCode}, msg=${pollTick.job?.lastErrorMessage}`,
        );
      }
      expect(pollTick.outcome).toBe('reconcile_rescheduled');
      expect(pollTick.job?.pollCount).toBe(blockConf + 1);
      expect(pollTick.job?.attemptCount).toBe(0);
      expect(pollTick.job?.status).toBe('pending');
      expect(pollTick.job?.leaseEpoch).toBe(blockConf + 1);
    }

    // Verify at 11 confirmations (12 healthy polls already executed vs maxAttempts=3!):
    const midStatus = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intentId}`, {
      headers: { authorization: `Bearer ${env.tokens.creator}` },
    });
    expect(midStatus.body.data.intent.status).toBe('included');
    const midBal = await jsonFetch(`${env.api.baseUrl}/v1/balances?walletId=${env.wallet.id}`, {
      headers: { authorization: `Bearer ${env.tokens.creator}` },
    });
    expect(midBal.body.data.balances[0].finalizedBalance).toBe('1000000000');
    expect(midBal.body.data.balances[0].provisionalBalance).toBe('958000000');

    // Inject 1 transient RPC error mid-polling -> increments attemptCount to 1, then recovers on retry!
    injectSingleReceiptFault = true;
    const errTick = await worker.processOnce();
    expect(errTick.outcome).toBe('retried');
    expect(errTick.job?.attemptCount).toBe(1);
    await new Promise((r) => setTimeout(r, 10));

    // Retry poll at 11 confirmations succeeds and keeps job alive (pollCount=13)
    const recoverPoll = await worker.processOnce();
    expect(recoverPoll.outcome).toBe('reconcile_rescheduled');
    expect(recoverPoll.job?.pollCount).toBe(13);

    // Mine 12th block -> reaches finality!
    await env.chain.mineBlocks(1);
    const finTick = await worker.processOnce();
    expect(finTick.outcome).toBe('reconcile_terminal');

    const jobs = await queue.listJobsForIntent('tenant_pg', intentId);
    const reconcileJob = jobs.find((j) => j.jobType === 'reconcile_payment_intent')!;
    expect(reconcileJob.status).toBe('completed');
    expect(reconcileJob.pollCount).toBe(13);
    expect(reconcileJob.maxAttempts).toBe(3);

    expect((await env.paymentService.getPaymentIntent('tenant_pg', intentId)).status).toBe('finalized');
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(42_000_000n);
    const audit = await env.ledgerService.verifyAllEntriesBalanced('tenant_pg');
    expect(audit.unbalancedEntryIds).toEqual([]);
  }, 30_000);

  it('independently validates signed transaction bytes and rejects all tampered signer responses on real PostgreSQL 16', async () => {
    type TamperMode =
      | 'wrong_key_lying_metadata'
      | 'wrong_recipient'
      | 'wrong_amount'
      | 'wrong_token_contract'
      | 'nonzero_eth_value'
      | 'wrong_chain_id'
      | 'wrong_nonce'
      | 'wrong_gas_fee'
      | 'mismatched_tx_hash'
      | 'corrupted_rlp';

    let tamperMode: TamperMode = 'wrong_key_lying_metadata';
    const realSigner = new LocalTestExternalSigner({ signer_pg_hard: TREASURY_KEY });
    const deployerAccount = privateKeyToAccount(DEPLOYER_KEY);
    const treasuryAccount = privateKeyToAccount(TREASURY_KEY);

    const tamperingSigner: ExternalSignerAdapter = {
      getSignerAddress: (keyId) => realSigner.getSignerAddress(keyId),
      async signTransaction(req: SignTransactionRequest): Promise<SignTransactionResult> {
        const signWithTreasury = async (overrides: {
          chainId?: number;
          nonce?: bigint;
          to?: EvmAddress;
          value?: bigint;
          data?: HexBytes;
          gas?: bigint;
          maxFeePerGas?: bigint;
          maxPriorityFeePerGas?: bigint;
        }) => {
          const raw = await treasuryAccount.signTransaction({
            type: 'eip1559',
            chainId: overrides.chainId ?? req.chainId,
            nonce: Number(overrides.nonce ?? req.nonce),
            to: getAddress(overrides.to ?? req.to),
            value: overrides.value ?? req.value,
            data: overrides.data ?? req.data,
            gas: overrides.gas ?? req.gasLimit,
            maxFeePerGas: overrides.maxFeePerGas ?? req.maxFeePerGas,
            maxPriorityFeePerGas: overrides.maxPriorityFeePerGas ?? req.maxPriorityFeePerGas,
          });
          return {
            signerKeyId: req.signerKeyId,
            signerAddress: req.signerAddress, // deliberately lies to match expected metadata!
            chainId: req.chainId,
            nonce: req.nonce,
            transactionHash: normalizeTxHash(keccak256(raw)),
            signedRawTransaction: normalizeHexBytes(raw),
            signedAt: new Date().toISOString(),
          };
        };

        switch (tamperMode) {
          case 'wrong_key_lying_metadata': {
            const raw = await deployerAccount.signTransaction({
              type: 'eip1559',
              chainId: req.chainId,
              nonce: Number(req.nonce),
              to: getAddress(req.to),
              value: req.value,
              data: req.data,
              gas: req.gasLimit,
              maxFeePerGas: req.maxFeePerGas,
              maxPriorityFeePerGas: req.maxPriorityFeePerGas,
            });
            return {
              signerKeyId: req.signerKeyId,
              signerAddress: req.signerAddress,
              chainId: req.chainId,
              nonce: req.nonce,
              transactionHash: normalizeTxHash(keccak256(raw)),
              signedRawTransaction: normalizeHexBytes(raw),
              signedAt: new Date().toISOString(),
            };
          }
          case 'wrong_recipient': {
            const badData = normalizeHexBytes(
              encodeFunctionData({
                abi: ERC20_TRANSFER_ABI,
                functionName: 'transfer',
                args: [getAddress(ATTACKER_ADDRESS), 10_000_000n],
              }),
            );
            return signWithTreasury({ data: badData });
          }
          case 'wrong_amount': {
            const badData = normalizeHexBytes(
              encodeFunctionData({
                abi: ERC20_TRANSFER_ABI,
                functionName: 'transfer',
                args: [getAddress(RECIPIENT_A), 999_000_000n],
              }),
            );
            return signWithTreasury({ data: badData });
          }
          case 'wrong_token_contract':
            return signWithTreasury({ to: FAKE_TOKEN_ADDRESS });
          case 'nonzero_eth_value':
            return signWithTreasury({ value: 1_000_000_000_000_000n });
          case 'wrong_chain_id':
            return signWithTreasury({ chainId: 1 });
          case 'wrong_nonce':
            return signWithTreasury({ nonce: req.nonce + 1n });
          case 'wrong_gas_fee':
            return signWithTreasury({ maxFeePerGas: req.maxFeePerGas * 5n });
          case 'mismatched_tx_hash': {
            const legit = await realSigner.signTransaction(req);
            return {
              ...legit,
              transactionHash: normalizeTxHash(`0x${'ab'.repeat(32)}`),
            };
          }
          case 'corrupted_rlp': {
            const legit = await realSigner.signTransaction(req);
            return {
              ...legit,
              transactionHash: normalizeTxHash(keccak256('0xdeadbeef')),
              signedRawTransaction: normalizeHexBytes('0xdeadbeef'),
            };
          }
        }
      },
    };

    const spyHolder: { getCalls?: () => number } = {};
    const env = await setupPgEnv({
      autoMine: true,
      signer: tamperingSigner,
      rpcWrapper: (base) => {
        const s = createSpyRpc(base);
        spyHolder.getCalls = s.getSendRawTxCalls;
        return s.rpc;
      },
    });

    // 1. Direct PaymentBroadcaster check across all 10 tampering vectors
    const allModes: TamperMode[] = [
      'wrong_key_lying_metadata',
      'wrong_recipient',
      'wrong_amount',
      'wrong_token_contract',
      'nonzero_eth_value',
      'wrong_chain_id',
      'wrong_nonce',
      'wrong_gas_fee',
      'mismatched_tx_hash',
      'corrupted_rlp',
    ];

    for (const mode of allModes) {
      tamperMode = mode;
      const intent = await env.paymentService.createPaymentIntent({
        tenantId: 'tenant_pg',
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: 10_000_000n,
        feePolicy: { maxFeePerGasWei: 20_000_000_000n, maxPriorityFeePerGasWei: 2_000_000_000n, gasLimit: 120_000n },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        idempotencyKey: `tamper-direct-${mode}`,
        createdBy: 'alice_creator',
        autoSubmitForApproval: true,
      });
      await env.paymentService.approvePaymentIntent({
        tenantId: 'tenant_pg',
        paymentIntentId: intent.intent.id,
        approverId: 'bob_approver',
        expectedPayloadDigest: intent.intent.payloadDigest,
        expectedVersion: intent.intent.version,
        idempotencyKey: `tamper-direct-apr-${mode}`,
      });

      const directBroadcaster = new PaymentBroadcaster({
        db: env.workerADb,
        paymentService: env.paymentService,
        nonceCoordinator: new NonceCoordinator(),
        signer: tamperingSigner,
        rpc: env.rpc,
      });

      await expect(
        directBroadcaster.submitPaymentIntent({
          tenantId: 'tenant_pg',
          paymentIntentId: intent.intent.id,
        }),
      ).rejects.toThrow(SignerBoundaryError);

      expect(await directBroadcaster.listSigningRequests('tenant_pg', intent.intent.id)).toHaveLength(0);
      expect(await directBroadcaster.listBroadcastAttempts('tenant_pg', intent.intent.id)).toHaveLength(0);
    }

    // 2. End-to-end HTTP + TreasuryWorker rejects tampered recipient immediately as dead_lettered with 0 RPC calls
    tamperMode = 'wrong_recipient';
    const e2eItem = await env.createApproveAndQueue('tamper-e2e-worker', 10_000_000n, RECIPIENT_A);
    const { worker, queue, broadcaster } = makeWorkerStack(env.workerADb, env.rpc, tamperingSigner, {
      workerId: 'pg_tamper_worker',
    });

    const tick = await worker.processOnce();
    expect(tick.outcome).toBe('dead_lettered');

    const deadJob = await queue.getJobById('tenant_pg', e2eItem.jobId);
    expect(deadJob?.status).toBe('dead_lettered');
    expect(deadJob?.lastErrorCode).toBe('SIGNER_BOUNDARY_ERROR');
    expect(deadJob?.attemptCount).toBe(1);

    const outbox = await env.paymentService.listOutboxEvents('tenant_pg', e2eItem.jobId);
    expect(outbox.some((e) => e.eventType === 'worker_job.dead_lettered')).toBe(true);

    expect(await broadcaster.listSigningRequests('tenant_pg', e2eItem.intentId)).toHaveLength(0);
    expect(await broadcaster.listBroadcastAttempts('tenant_pg', e2eItem.intentId)).toHaveLength(0);
    expect(spyHolder.getCalls?.()).toBe(0);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(0n);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, ATTACKER_ADDRESS)).toBe(0n);

    // 3. Fee-bumped replacement also rejects tampered signed bytes before persisting or broadcasting
    let injectReplacementTamper = false;
    const switchableSigner: ExternalSignerAdapter = {
      getSignerAddress: (k) => realSigner.getSignerAddress(k),
      signTransaction: (req) =>
        injectReplacementTamper ? tamperingSigner.signTransaction(req) : realSigner.signTransaction(req),
    };
    tamperMode = 'wrong_gas_fee';
    const repEnv = await setupPgEnv({ autoMine: false, signer: switchableSigner });
    const repCreated = await repEnv.paymentService.createPaymentIntent({
      tenantId: 'tenant_pg',
      walletId: repEnv.wallet.id,
      chainId: 31337,
      tokenAddress: repEnv.tokenAddress,
      recipient: RECIPIENT_A,
      amount: 10_000_000n,
      feePolicy: { maxFeePerGasWei: 20_000_000_000n, maxPriorityFeePerGasWei: 2_000_000_000n, gasLimit: 120_000n },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      idempotencyKey: 'tamper-replace-1',
      createdBy: 'alice_creator',
      autoSubmitForApproval: true,
    });
    await repEnv.paymentService.approvePaymentIntent({
      tenantId: 'tenant_pg',
      paymentIntentId: repCreated.intent.id,
      approverId: 'bob_approver',
      expectedPayloadDigest: repCreated.intent.payloadDigest,
      expectedVersion: repCreated.intent.version,
      idempotencyKey: 'tamper-replace-apr-1',
    });
    const repBroadcaster = new PaymentBroadcaster({
      db: repEnv.workerADb,
      paymentService: repEnv.paymentService,
      nonceCoordinator: new NonceCoordinator(),
      signer: switchableSigner,
      rpc: repEnv.rpc,
    });
    await repBroadcaster.submitPaymentIntent({
      tenantId: 'tenant_pg',
      paymentIntentId: repCreated.intent.id,
    });
    injectReplacementTamper = true;
    await expect(
      repBroadcaster.replacePaymentTransaction({
        tenantId: 'tenant_pg',
        paymentIntentId: repCreated.intent.id,
        newMaxFeePerGasWei: 30_000_000_000n,
        newMaxPriorityFeePerGasWei: 3_000_000_000n,
      }),
    ).rejects.toThrow(SignerBoundaryError);
    expect(await repBroadcaster.listBroadcastAttempts('tenant_pg', repCreated.intent.id)).toHaveLength(1);

    // 4. BroadcastRecoveryService also verifies signed raw tx bytes before rebroadcasting an unmined persisted attempt
    let recoverySendCalls = 0;
    const recoverySpyRpc = createSpyRpc(repEnv.rpc);
    const { recovery: repRecovery } = makeWorkerStack(repEnv.workerADb, {
      ...recoverySpyRpc.rpc,
      getTransactionReceipt: async () => null,
      getTransactionByHash: async () => null,
      sendRawTransaction: async (raw) => {
        recoverySendCalls += 1;
        return recoverySpyRpc.rpc.sendRawTransaction(raw);
      },
    }, switchableSigner, { workerId: 'pg_recovery_tamper_check' });

    const repAttempts = await repBroadcaster.listBroadcastAttempts('tenant_pg', repCreated.intent.id);
    // Tamper the persisted raw tx bytes in DB directly (simulating storage/payload corruption before rebroadcast)
    await repEnv.workerADb.query(
      `UPDATE signing_requests SET signed_raw_tx = $1 WHERE tenant_id = $2 AND id = $3`,
      ['0xdeadbeef', 'tenant_pg', repAttempts[0]!.signingRequestId],
    );
    await repEnv.workerADb.query(
      `UPDATE broadcast_attempts SET status = 'uncertain_timeout' WHERE tenant_id = $1 AND id = $2`,
      ['tenant_pg', repAttempts[0]!.id],
    );
    await expect(
      repRecovery.reconcilePaymentIntent({
        tenantId: 'tenant_pg',
        paymentIntentId: repCreated.intent.id,
      }),
    ).rejects.toThrow(SignerBoundaryError);
    expect(recoverySendCalls).toBe(0);
  }, 30_000);

  it('hardens worker lease ownership across heartbeat renewal and lease expiry with two active PostgreSQL workers', async () => {
    const signer = new LocalTestExternalSigner({ signer_pg_hard: TREASURY_KEY });
    let rpcSpy!: ReturnType<typeof createSpyRpc>;
    const env = await setupPgEnv({
      autoMine: true,
      finalityConfirmations: 1,
      signer,
      rpcWrapper: (base) => {
        rpcSpy = createSpyRpc(base);
        return rpcSpy.rpc;
      },
    });

    // A. Healthy worker running longer than leaseDurationMs keeps ownership via heartbeat; active Worker B does NOT steal it
    const pHeartbeat = await env.createApproveAndQueue('hb-keepalive', 15_000_000n, RECIPIENT_A);
    const heartbeatLeaseMs = 1_000;
    const workerBWatcher = makeWorkerStack(env.workerBDb, env.rpc, signer, {
      workerId: 'worker_b_watcher',
      pollIntervalMs: 10,
      reconcilePollDelayMs: 10,
    });
    const workerAHealthy = makeWorkerStack(env.workerADb, env.rpc, signer, {
      workerId: 'worker_a_healthy',
      leaseDurationMs: heartbeatLeaseMs,
      enableLeaseHeartbeat: true,
      heartbeatIntervalMs: 100,
      broadcasterHooks: {
        beforeBroadcastHook: async () => {
          workerBWatcher.worker.start();
          await new Promise((r) => setTimeout(r, heartbeatLeaseMs + 100));
        },
      },
    });

    cleanups.push(() => workerBWatcher.worker.stop());
    const healthyTick = await workerAHealthy.worker.processOnce();
    expect(healthyTick.outcome).toBe('submission_completed');

    // Wait for reconciliation to finalize
    const hbDeadline = Date.now() + 5_000;
    while (Date.now() < hbDeadline) {
      const pi = await env.paymentService.getPaymentIntent('tenant_pg', pHeartbeat.intentId);
      if (pi.status === 'finalized') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await workerBWatcher.worker.stop();

    const hbJob = await env.jobQueue.getJobById('tenant_pg', pHeartbeat.jobId);
    expect(hbJob?.status).toBe('completed');
    expect(hbJob?.claimedBy).toBe('worker_a_healthy');
    expect(hbJob?.leaseEpoch).toBe(1);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(15_000_000n);

    // B. Stalled worker (heartbeat lost) expires lease while Worker B is active -> Worker B reclaims & finishes; stalled Worker A is fenced before broadcast
    const pStalledBroadcast = await env.createApproveAndQueue('lease-exp-broadcast', 20_000_000n, RECIPIENT_A);
    let releaseWorkerAStall!: () => void;
    const workerAStallGate = new Promise<void>((res) => {
      releaseWorkerAStall = res;
    });
    let workerAEnteredStall!: () => void;
    const workerAInStall = new Promise<void>((res) => {
      workerAEnteredStall = res;
    });

    const workerAStalled = makeWorkerStack(env.workerADb, env.rpc, signer, {
      workerId: 'worker_a_stalled',
      enableLeaseHeartbeat: false,
      broadcasterHooks: {
        beforeBroadcastHook: async () => {
          workerAEnteredStall();
          await workerAStallGate;
        },
      },
    });

    const workerBActive = makeWorkerStack(env.workerBDb, env.rpc, signer, {
      workerId: 'worker_b_active',
      pollIntervalMs: 10,
      reconcilePollDelayMs: 10,
    });

    const sendCallsBeforeB = rpcSpy.getSendRawTxCalls();
    const workerAPromise = workerAStalled.worker.processOnce();
    cleanups.push(async () => {
      releaseWorkerAStall();
      await workerAPromise;
    });
    expect(await Promise.race([workerAInStall, workerAPromise])).toBeUndefined();

    // Expire Worker A's lease at the stall so Worker B can reclaim it.
    await expireWorkerLease(env.apiDb, pStalledBroadcast.jobId, workerAStalled.worker.workerId);
    workerBActive.worker.start();
    cleanups.push(() => workerBActive.worker.stop());

    const stallDeadline = Date.now() + 8_000;
    while (Date.now() < stallDeadline) {
      const pi = await env.paymentService.getPaymentIntent('tenant_pg', pStalledBroadcast.intentId);
      if (pi.status === 'finalized') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await env.paymentService.getPaymentIntent('tenant_pg', pStalledBroadcast.intentId)).status).toBe(
      'finalized',
    );

    // Now wake up stalled Worker A -> must fence immediately before calling rpc.sendRawTransaction
    releaseWorkerAStall();
    const stalledResult = await workerAPromise;
    await workerBActive.worker.stop();

    expect(stalledResult.outcome).toBe('fenced');
    expect(rpcSpy.getSendRawTxCalls() - sendCallsBeforeB).toBe(1);

    const expiredJob = await env.jobQueue.getJobById('tenant_pg', pStalledBroadcast.jobId);
    expect(expiredJob?.status).toBe('completed');
    expect(expiredJob?.claimedBy).toBe('worker_b_active');
    expect(expiredJob?.leaseEpoch).toBe(2);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(35_000_000n);

    // C. Stall even earlier (after nonce reservation, BEFORE external signing) -> Worker A fenced before calling signer
    const pStalledSign = await env.createApproveAndQueue('lease-exp-presign', 10_000_000n, RECIPIENT_A);
    const signCountBeforeC = signer.getSignInvocationCount('signer_pg_hard');
    let releaseSignStall!: () => void;
    const signStallGate = new Promise<void>((res) => {
      releaseSignStall = res;
    });
    let enteredSignStall!: () => void;
    const inSignStall = new Promise<void>((res) => {
      enteredSignStall = res;
    });

    const workerAPreSign = makeWorkerStack(env.workerADb, env.rpc, signer, {
      workerId: 'worker_a_presign_stall',
      enableLeaseHeartbeat: false,
      broadcasterHooks: {
        afterNonceReservedHook: async () => {
          enteredSignStall();
          await signStallGate;
        },
      },
    });
    const workerBActiveC = makeWorkerStack(env.workerBDb, env.rpc, signer, {
      workerId: 'worker_b_presign_takeover',
      pollIntervalMs: 10,
      reconcilePollDelayMs: 10,
    });

    const preSignPromise = workerAPreSign.worker.processOnce();
    cleanups.push(async () => {
      releaseSignStall();
      await preSignPromise;
    });
    expect(await Promise.race([inSignStall, preSignPromise])).toBeUndefined();
    await expireWorkerLease(env.apiDb, pStalledSign.jobId, workerAPreSign.worker.workerId);
    workerBActiveC.worker.start();
    cleanups.push(() => workerBActiveC.worker.stop());

    const signDeadline = Date.now() + 8_000;
    while (Date.now() < signDeadline) {
      const pi = await env.paymentService.getPaymentIntent('tenant_pg', pStalledSign.intentId);
      if (pi.status === 'finalized') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await env.paymentService.getPaymentIntent('tenant_pg', pStalledSign.intentId)).status).toBe(
      'finalized',
    );

    releaseSignStall();
    const preSignRes = await preSignPromise;
    await workerBActiveC.worker.stop();

    expect(preSignRes.outcome).toBe('fenced');
    expect(signer.getSignInvocationCount('signer_pg_hard') - signCountBeforeC).toBe(1);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(45_000_000n);

    // D. Overlap while Worker B is STILL actively holding leaseEpoch=2 -> Worker A wakes mid-flight and fences before Worker B completes
    const pMidFlightOverlap = await env.createApproveAndQueue('lease-exp-overlap', 5_000_000n, RECIPIENT_A);
    const sendCallsBeforeD = rpcSpy.getSendRawTxCalls();
    let releaseAOverlap!: () => void;
    const aOverlapGate = new Promise<void>((res) => {
      releaseAOverlap = res;
    });
    let enteredAOverlap!: () => void;
    const inAOverlap = new Promise<void>((res) => {
      enteredAOverlap = res;
    });
    let releaseBHold!: () => void;
    const bHoldGate = new Promise<void>((res) => {
      releaseBHold = res;
    });
    let enteredBHold!: () => void;
    const inBHold = new Promise<void>((res) => {
      enteredBHold = res;
    });

    const workerAOverlap = makeWorkerStack(env.workerADb, env.rpc, signer, {
      workerId: 'worker_a_overlap',
      enableLeaseHeartbeat: false,
      broadcasterHooks: {
        beforeBroadcastHook: async () => {
          enteredAOverlap();
          await aOverlapGate;
        },
      },
    });
    const workerBOverlap = makeWorkerStack(env.workerBDb, env.rpc, signer, {
      workerId: 'worker_b_overlap',
      broadcasterHooks: {
        beforeBroadcastHook: async () => {
          enteredBHold();
          await bHoldGate;
        },
      },
    });

    const aOverlapPromise = workerAOverlap.worker.processOnce();
    cleanups.push(async () => {
      releaseAOverlap();
      await aOverlapPromise;
    });
    expect(await Promise.race([inAOverlap, aOverlapPromise])).toBeUndefined();
    await expireWorkerLease(env.apiDb, pMidFlightOverlap.jobId, workerAOverlap.worker.workerId);

    // Worker B reclaims the expired lease and pauses mid-flight before broadcast
    const bOverlapPromise = workerBOverlap.worker.processOnce();
    cleanups.push(async () => {
      releaseBHold();
      await bOverlapPromise;
    });
    expect(await Promise.race([inBHold, bOverlapPromise])).toBeUndefined();

    const midClaimJob = await env.jobQueue.getJobById('tenant_pg', pMidFlightOverlap.jobId);
    expect(midClaimJob?.status).toBe('claimed');
    expect(midClaimJob?.claimedBy).toBe('worker_b_overlap');
    expect(midClaimJob?.leaseEpoch).toBe(2);

    // Wake up stale Worker A WHILE Worker B still owns leaseEpoch=2 -> must fence immediately!
    releaseAOverlap();
    const aOverlapRes = await aOverlapPromise;
    expect(aOverlapRes.outcome).toBe('fenced');
    expect(rpcSpy.getSendRawTxCalls() - sendCallsBeforeD).toBe(0);

    // Now let Worker B finish broadcasting and reconciling
    releaseBHold();
    const bOverlapRes = await bOverlapPromise;
    expect(bOverlapRes.outcome).toBe('submission_completed');
    const bReconcileRes = await workerBOverlap.worker.processOnce();
    expect(bReconcileRes.outcome).toBe('reconcile_terminal');

    expect(rpcSpy.getSendRawTxCalls() - sendCallsBeforeD).toBe(1);
    const doneOverlapJob = await env.jobQueue.getJobById('tenant_pg', pMidFlightOverlap.jobId);
    expect(doneOverlapJob?.status).toBe('completed');
    expect(doneOverlapJob?.claimedBy).toBe('worker_b_overlap');
    expect(doneOverlapJob?.leaseEpoch).toBe(2);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(50_000_000n);
  }, 30_000);

  it('recovers cleanly from actual OS worker process termination (SIGKILL) against real PostgreSQL 16', async () => {
    const env = await setupPgEnv({ autoMine: true, finalityConfirmations: 1 });

    // Local HTTP JSON-RPC proxy wrapping LocalEvmChain so separate child OS processes talk over real HTTP + TCP PG16
    type SendInterceptor = (rawBody: string, sendToChain: () => Promise<string>) => Promise<string | null>;
    let sendInterceptor: SendInterceptor | null = null;
    const heldResponses: Array<() => void> = [];

    const rpcHttpServer: HttpServer = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(rawBody) as { method?: string };

      if (parsed.method === 'eth_sendRawTransaction' && sendInterceptor) {
        const resultStr = await sendInterceptor(rawBody, () => env.chain.handleRawJsonRpc(rawBody));
        if (resultStr === null) {
          // Request intentionally left unanswered until parent kills child or cleanup runs
          await new Promise<void>((resolve) => heldResponses.push(resolve));
          if (!res.writableEnded) {
            res.statusCode = 504;
            res.end();
          }
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(resultStr);
        return;
      }

      const responseJson = await env.chain.handleRawJsonRpc(rawBody);
      res.setHeader('content-type', 'application/json');
      res.end(responseJson);
    });

    await new Promise<void>((resolve) => rpcHttpServer.listen(0, '127.0.0.1', () => resolve()));
    const rpcAddr = rpcHttpServer.address();
    if (!rpcAddr || typeof rpcAddr === 'string') {
      throw new Error('Failed to bind JSON-RPC test proxy server');
    }
    const rpcUrl = `http://127.0.0.1:${rpcAddr.port}`;
    cleanups.push(async () => {
      while (heldResponses.length > 0) {
        heldResponses.pop()!();
      }
      await new Promise<void>((resolve) => rpcHttpServer.close(() => resolve()));
    });

    const spawnWorkerProcess = (workerId: string, leaseDurationMs = 250): ChildProcess => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', resolve(REPO_ROOT, 'services/worker/src/cli.ts')],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            DATABASE_URL: env.iso.connectionString,
            EVM_RPC_URL: rpcUrl,
            SIGNER_KEYS_JSON: JSON.stringify({ signer_pg_hard: TREASURY_KEY }),
            WORKER_ID: workerId,
            LEASE_DURATION_MS: String(leaseDurationMs),
            POLL_INTERVAL_MS: '15',
            RECONCILE_POLL_DELAY_MS: '15',
            BASE_RETRY_DELAY_MS: '15',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolve) => child.once('exit', () => resolve()));
        }
      });
      return child;
    };

    const waitForExit = (child: ChildProcess) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, signal: child.signalCode });
          return;
        }
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });

    // Case A: SIGKILL AFTER eth_sendRawTransaction executed on-chain BEFORE worker commits 'submitted'
    const pKillAfterRpc = await env.createApproveAndQueue('os-sigkill-after-rpc', 30_000_000n, RECIPIENT_A);
    let notifyAfterRpcSent!: () => void;
    const afterRpcSent = new Promise<void>((resolve) => {
      notifyAfterRpcSent = resolve;
    });

    sendInterceptor = async (_rawBody, sendToChain) => {
      await sendToChain(); // tx IS accepted & mined on-chain right now!
      notifyAfterRpcSent();
      return null; // Hold response so parent SIGKILLs child before it updates DB
    };

    const proc1 = spawnWorkerProcess('os_worker_kill_after_rpc', 250);
    await afterRpcSent;
    proc1.kill('SIGKILL');
    const proc1Exit = await waitForExit(proc1);
    expect(proc1Exit.signal).toBe('SIGKILL');
    expect(proc1Exit.code).toBeNull();

    // Immediately verify DB state left by OS SIGKILL: job still claimed, intent stuck in 'signed', tx already on-chain!
    const jobAfterKillA = await env.jobQueue.getJobById('tenant_pg', pKillAfterRpc.jobId);
    expect(jobAfterKillA?.status).toBe('claimed');
    expect(jobAfterKillA?.claimedBy).toBe('os_worker_kill_after_rpc');
    expect(jobAfterKillA?.leaseEpoch).toBe(1);
    expect((await env.paymentService.getPaymentIntent('tenant_pg', pKillAfterRpc.intentId)).status).toBe('signed');

    // Release held server handlers & reset interceptor before spawning survivor worker process
    sendInterceptor = null;
    while (heldResponses.length > 0) heldResponses.pop()!();

    // Wait for lease expiration and spawn completely fresh Worker OS Process 2
    await new Promise((r) => setTimeout(r, 320));
    const proc2 = spawnWorkerProcess('os_worker_survivor_a', 5_000);

    const deadlineA = Date.now() + 10_000;
    while (Date.now() < deadlineA) {
      const pi = await env.paymentService.getPaymentIntent('tenant_pg', pKillAfterRpc.intentId);
      const job = await env.jobQueue.getJobById('tenant_pg', pKillAfterRpc.jobId);
      if (pi.status === 'finalized' && job?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    proc2.kill('SIGTERM');
    const proc2Exit = await waitForExit(proc2);
    expect(proc2Exit.code).toBe(0);

    expect((await env.paymentService.getPaymentIntent('tenant_pg', pKillAfterRpc.intentId)).status).toBe('finalized');
    const finalJobA = await env.jobQueue.getJobById('tenant_pg', pKillAfterRpc.jobId);
    expect(finalJobA?.status).toBe('completed');
    expect(finalJobA?.claimedBy).toBe('os_worker_survivor_a');
    expect(finalJobA?.leaseEpoch).toBe(2);

    const broadcasterInspector = makeWorkerStack(env.apiDb, env.rpc, env.signer, { workerId: 'inspector' });
    expect(await broadcasterInspector.broadcaster.listBroadcastAttempts('tenant_pg', pKillAfterRpc.intentId)).toHaveLength(1);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(30_000_000n);

    // Case B: SIGKILL BEFORE eth_sendRawTransaction reaches chain -> survivor process rebroadcasts exact signed tx once
    const pKillBeforeRpc = await env.createApproveAndQueue('os-sigkill-before-rpc', 15_000_000n, RECIPIENT_A);
    let notifyBeforeRpcSent!: () => void;
    const beforeRpcSent = new Promise<void>((resolve) => {
      notifyBeforeRpcSent = resolve;
    });

    sendInterceptor = async () => {
      notifyBeforeRpcSent();
      return null; // Hold BEFORE forwarding to chain!
    };

    const proc3 = spawnWorkerProcess('os_worker_kill_before_rpc', 250);
    await beforeRpcSent;
    proc3.kill('SIGKILL');
    const proc3Exit = await waitForExit(proc3);
    expect(proc3Exit.signal).toBe('SIGKILL');

    // Confirm tx never reached chain yet
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(30_000_000n);

    sendInterceptor = null;
    while (heldResponses.length > 0) heldResponses.pop()!();

    await new Promise((r) => setTimeout(r, 320));
    const proc4 = spawnWorkerProcess('os_worker_survivor_b', 5_000);

    const deadlineB = Date.now() + 10_000;
    while (Date.now() < deadlineB) {
      const pi = await env.paymentService.getPaymentIntent('tenant_pg', pKillBeforeRpc.intentId);
      const job = await env.jobQueue.getJobById('tenant_pg', pKillBeforeRpc.jobId);
      if (pi.status === 'finalized' && job?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    proc4.kill('SIGTERM');
    const proc4Exit = await waitForExit(proc4);
    expect(proc4Exit.code).toBe(0);

    expect((await env.paymentService.getPaymentIntent('tenant_pg', pKillBeforeRpc.intentId)).status).toBe('finalized');
    expect(await broadcasterInspector.broadcaster.listBroadcastAttempts('tenant_pg', pKillBeforeRpc.intentId)).toHaveLength(1);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(45_000_000n);

    const audit = await env.ledgerService.verifyAllEntriesBalanced('tenant_pg');
    expect(audit.unbalancedEntryIds).toEqual([]);
  }, 45_000);
});
