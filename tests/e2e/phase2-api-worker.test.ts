import { encodeFunctionData, getAddress, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SignerBoundaryError,
  normalizeHexBytes,
  normalizeTxHash,
  type EvmAddress,
  type EvmRpcAdapter,
  type ExternalSignerAdapter,
  type SignTransactionRequest,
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
  PgliteDatabaseClient,
  runMigrations,
} from '@stp/treasury';
import {
  SimulatedWorkerTerminationError,
  TreasuryWorker,
  WorkerJobQueue,
} from '@stp/worker';
import { createTreasuryApiServer, type RunningTreasuryApiServer } from '@stp/api';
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

describe('Phase 2 E2E (PGlite): HTTP API + Auth + Durable Worker + Local EVM', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupPhase2Stack(options: {
    autoMine?: boolean;
    finalityConfirmations?: number;
    signerOverride?: ExternalSignerAdapter;
    rpcOverride?: (base: EdrEvmRpcAdapter) => EvmRpcAdapter;
    broadcasterHooks?: Partial<ConstructorParameters<typeof PaymentBroadcaster>[0]>;
  } = {}) {
    const db = await PgliteDatabaseClient.create();
    cleanups.push(() => db.close());
    await runMigrations(db);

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
    const signer = options.signerOverride ?? new LocalTestExternalSigner({ signer_1: TREASURY_KEY });

    const authService = new AuthService(db);
    const paymentService = new PaymentIntentService(db);
    const ledgerService = new LedgerService(db);
    const nonceCoordinator = new NonceCoordinator();
    const jobQueue = new WorkerJobQueue(db);

    const wallet = await paymentService.registerWallet({
      id: 'wal_p2_main',
      tenantId: 'tenant_alpha',
      label: 'Alpha Treasury Wallet',
      address: TREASURY_ADDRESS,
      signerKeyId: 'signer_1',
    });
    await paymentService.registerSupportedAsset({
      tenantId: 'tenant_alpha',
      chainId: 31337,
      tokenAddress,
      symbol: 'MUSDC',
      name: 'Mock USDC',
      decimals: 6,
      finalityConfirmations: options.finalityConfirmations ?? 1,
    });
    const accounts = await ledgerService.ensureStandardWalletAccounts({
      tenantId: 'tenant_alpha',
      walletId: wallet.id,
      chainId: 31337,
      tokenAddress,
    });
    await ledgerService.postJournalEntry({
      tenantId: 'tenant_alpha',
      chainId: 31337,
      tokenAddress,
      postingTier: 'finalized',
      referenceType: 'funding',
      referenceId: 'p2_init',
      description: 'Initial Alpha treasury balance',
      idempotencyKey: 'p2-init-funding',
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
      ...options.broadcasterHooks,
    });
    const recovery = new BroadcastRecoveryService(db, paymentService, ledgerService, nonceCoordinator, rpc);

    const api: RunningTreasuryApiServer = await createTreasuryApiServer({
      db,
      authService,
      paymentService,
      ledgerService,
      jobQueue,
      broadcaster,
      host: '127.0.0.1',
      port: 0,
    });
    cleanups.push(() => api.close());

    const creatorKey = await authService.issueApiKey({
      tenantId: 'tenant_alpha',
      actorId: 'operator_alice',
      actorType: 'human',
      roles: ['payment:create', 'payment:read', 'balance:read'],
      label: 'Alice Creator Key',
    });
    const approverKey = await authService.issueApiKey({
      tenantId: 'tenant_alpha',
      actorId: 'approver_bob',
      actorType: 'human',
      roles: ['payment:approve', 'payment:read', 'balance:read'],
      label: 'Bob Approver Key',
    });
    const submitterKey = await authService.issueApiKey({
      tenantId: 'tenant_alpha',
      actorId: 'dispatcher_svc',
      actorType: 'service',
      roles: ['payment:submit', 'payment:read'],
      label: 'Dispatcher Service Key',
    });
    const otherTenantKey = await authService.issueApiKey({
      tenantId: 'tenant_beta',
      actorId: 'beta_admin',
      actorType: 'human',
      roles: ['payment:create', 'payment:approve', 'payment:submit', 'payment:read', 'balance:read'],
      label: 'Beta Admin Key',
    });

    return {
      db,
      chain,
      tokenAddress,
      initialSupply,
      wallet,
      accounts,
      rpc,
      signer,
      authService,
      paymentService,
      ledgerService,
      jobQueue,
      broadcaster,
      recovery,
      api,
      tokens: {
        creator: creatorKey.token,
        approver: approverKey.token,
        submitter: submitterKey.token,
        otherTenant: otherTenantKey.token,
      },
      keyRecords: {
        creator: creatorKey.apiKey,
      },
    };
  }

  it('executes complete create -> independent approval -> queued submission -> inclusion -> finalization over HTTP and worker with consistent ledger balances', async () => {
    const env = await setupPhase2Stack({ autoMine: false, finalityConfirmations: 3 });

    const health = await jsonFetch(`${env.api.baseUrl}/healthz`);
    expect(health.status).toBe(200);
    const ready = await jsonFetch(`${env.api.baseUrl}/readyz`);
    expect(ready.status).toBe(200);

    // 1. Creator creates payment intent -> pending_approval
    const createRes = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'http-create-1',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '125500000',
        feePolicy: {
          maxFeePerGasWei: '20000000000',
          maxPriorityFeePerGasWei: '2000000000',
          gasLimit: '120000',
        },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.replayed).toBe(false);
    const createdIntent = createRes.body.data.intent;
    expect(createdIntent.status).toBe('pending_approval');
    expect(createdIntent.createdBy).toBe('operator_alice');

    // 2. Independent approver approves exact payload digest
    const approveRes = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${createdIntent.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.approver}`,
        'content-type': 'application/json',
        'idempotency-key': 'http-approve-1',
      },
      body: JSON.stringify({
        expectedPayloadDigest: createdIntent.payloadDigest,
        expectedVersion: createdIntent.version,
      }),
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.intent.status).toBe('approved');
    expect(approveRes.body.data.intent.approvedBy).toBe('approver_bob');

    // 3. Submitter service queues submission atomically -> 202 Accepted
    const submitRes = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${createdIntent.id}/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.submitter}`,
        'content-type': 'application/json',
        'idempotency-key': 'http-submit-1',
      },
      body: JSON.stringify({ expectedVersion: approveRes.body.data.intent.version }),
    });
    expect(submitRes.status).toBe(202);
    expect(submitRes.body.data.queued).toBe(true);
    expect(submitRes.body.data.job.jobType).toBe('submit_payment_intent');

    const worker = new TreasuryWorker({
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
      reconcilePollDelayMs: 0,
    });

    // Tick 1: worker claims & executes submit_payment_intent -> enqueues reconcile_payment_intent
    const tick1 = await worker.processOnce();
    expect(tick1.outcome).toBe('submission_completed');

    // Mine 1 block (1 confirmation < 3 finalityConfirmations)
    await env.chain.mineBlocks(1);

    // Tick 2: worker reconciles inclusion -> provisional ledger entry posted & poll rescheduled
    const tick2 = await worker.processOnce();
    expect(tick2.outcome).toBe('reconcile_rescheduled');

    const midStatus = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${createdIntent.id}`, {
      headers: { authorization: `Bearer ${env.tokens.creator}` },
    });
    expect(midStatus.status).toBe(200);
    expect(midStatus.body.data.intent.status).toBe('included');

    const midBalances = await jsonFetch(
      `${env.api.baseUrl}/v1/balances?walletId=${env.wallet.id}`,
      { headers: { authorization: `Bearer ${env.tokens.creator}` } },
    );
    expect(midBalances.status).toBe(200);
    expect(midBalances.body.data.balances[0].finalizedBalance).toBe('1000000000');
    expect(midBalances.body.data.balances[0].provisionalDelta).toBe('-125500000');
    expect(midBalances.body.data.balances[0].provisionalBalance).toBe('874500000');

    // Mine 2 more blocks -> reaches 3 confirmations (finality)
    await env.chain.mineBlocks(2);

    // Tick 3: worker finalizes payment & reverses provisional hold + posts finalized settlement
    const tick3 = await worker.processOnce();
    expect(tick3.outcome).toBe('reconcile_terminal');

    const finalStatus = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${createdIntent.id}`, {
      headers: { authorization: `Bearer ${env.tokens.creator}` },
    });
    expect(finalStatus.status).toBe(200);
    expect(finalStatus.body.data.intent.status).toBe('finalized');
    expect(finalStatus.body.data.workerJobs).toHaveLength(2);
    expect(finalStatus.body.data.workerJobs.every((j: any) => j.status === 'completed')).toBe(true);
    expect(finalStatus.body.data.journalEntries).toHaveLength(3); // provisional + reversal + finalized

    const finalBalances = await jsonFetch(
      `${env.api.baseUrl}/v1/balances?walletId=${env.wallet.id}`,
      { headers: { authorization: `Bearer ${env.tokens.approver}` } },
    );
    expect(finalBalances.status).toBe(200);
    expect(finalBalances.body.data.balances[0].finalizedBalance).toBe('874500000');
    expect(finalBalances.body.data.balances[0].provisionalDelta).toBe('0');
    expect(finalBalances.body.data.balances[0].provisionalBalance).toBe('874500000');

    // On-chain balances and balanced journal audit confirm 100% consistency
    expect(await env.rpc.readErc20Balance(env.tokenAddress, TREASURY_ADDRESS)).toBe(874_500_000n);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(125_500_000n);
    const audit = await env.ledgerService.verifyAllEntriesBalanced('tenant_alpha');
    expect(audit.unbalancedEntryIds).toEqual([]);
  });

  it('enforces authentication, role separation, independent approver, and cross-tenant isolation', async () => {
    const env = await setupPhase2Stack();

    // Missing / malformed / invalid bearer tokens -> 401
    expect((await jsonFetch(`${env.api.baseUrl}/v1/balances`)).status).toBe(401);
    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/balances`, {
          headers: { authorization: 'Bearer invalid_token_xyz' },
        })
      ).status,
    ).toBe(401);

    // Wrong role -> 403
    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.tokens.approver}`,
            'content-type': 'application/json',
            'idempotency-key': 'role-deny-1',
          },
          body: JSON.stringify({
            walletId: env.wallet.id,
            chainId: 31337,
            tokenAddress: env.tokenAddress,
            recipient: RECIPIENT_A,
            amount: '1000000',
            feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/balances`, {
          headers: { authorization: `Bearer ${env.tokens.submitter}` },
        })
      ).status,
    ).toBe(403);

    // Create legitimate intent as operator_alice
    const createRes = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'auth-create-1',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '5000000',
        feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    const intent = createRes.body.data.intent;

    // Creator lacks approve role -> 403
    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.tokens.creator}`,
            'content-type': 'application/json',
            'idempotency-key': 'self-approve-rbac',
          },
          body: JSON.stringify({
            expectedPayloadDigest: intent.payloadDigest,
            expectedVersion: intent.version,
          }),
        })
      ).status,
    ).toBe(403);

    // Even if an operator key is misconfigured with BOTH create + approve roles, domain rejects self-approval (403)
    const dualRole = await env.authService.issueApiKey({
      tenantId: 'tenant_alpha',
      actorId: 'operator_alice',
      actorType: 'human',
      roles: ['payment:create', 'payment:approve'],
      label: 'Over-privileged Alice Key',
    });
    const selfApproveRes = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dualRole.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'self-approve-domain',
      },
      body: JSON.stringify({
        expectedPayloadDigest: intent.payloadDigest,
        expectedVersion: intent.version,
      }),
    });
    expect(selfApproveRes.status).toBe(403);
    expect(selfApproveRes.body.error.code).toBe('APPROVAL_POLICY_ERROR');

    // Cross-tenant isolation: tenant_beta cannot access tenant_alpha's intent or specify tenantId=tenant_alpha
    const crossRead = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}`, {
      headers: { authorization: `Bearer ${env.tokens.otherTenant}` },
    });
    expect(crossRead.status).toBe(404);

    const crossOverride = await jsonFetch(`${env.api.baseUrl}/v1/balances?tenantId=tenant_alpha`, {
      headers: { authorization: `Bearer ${env.tokens.otherTenant}` },
    });
    expect(crossOverride.status).toBe(403);

    // Revoking and expiring API keys immediately blocks access
    await env.authService.revokeApiKey('tenant_alpha', env.keyRecords.creator.id);
    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/balances`, {
          headers: { authorization: `Bearer ${env.tokens.creator}` },
        })
      ).status,
    ).toBe(401);

    const expiredKey = await env.authService.issueApiKey({
      tenantId: 'tenant_alpha',
      actorId: 'expired_user',
      actorType: 'human',
      roles: ['balance:read'],
      label: 'Expired Key',
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    });
    expect(
      (
        await jsonFetch(`${env.api.baseUrl}/v1/balances`, {
          headers: { authorization: `Bearer ${expiredKey.token}` },
        })
      ).status,
    ).toBe(401);
  });

  it('deduplicates duplicate API create, approve, and submit requests and rejects conflicting idempotency payloads', async () => {
    const env = await setupPhase2Stack({ autoMine: true, finalityConfirmations: 1 });

    // Missing Idempotency-Key -> 400
    const noIdem = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '10000000',
        feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    expect(noIdem.status).toBe(400);

    const createPayload = JSON.stringify({
      walletId: env.wallet.id,
      chainId: 31337,
      tokenAddress: env.tokenAddress,
      recipient: RECIPIENT_A,
      amount: '25000000',
      feePolicy: { maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000', gasLimit: '120000' },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    // Duplicate concurrent POST /v1/payment-intents with same Idempotency-Key
    const [c1, c2] = await Promise.all([
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.creator}`,
          'content-type': 'application/json',
          'idempotency-key': 'dup-create-key',
        },
        body: createPayload,
      }),
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.creator}`,
          'content-type': 'application/json',
          'idempotency-key': 'dup-create-key',
        },
        body: createPayload,
      }),
    ]);
    expect([c1.status, c2.status].sort()).toEqual([200, 201]);
    expect(c1.body.data.intent.id).toBe(c2.body.data.intent.id);

    // Reusing same Idempotency-Key with altered amount -> 409 IDEMPOTENCY_CONFLICT
    const driftCreate = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'dup-create-key',
      },
      body: JSON.stringify({ ...JSON.parse(createPayload), amount: '26000000' }),
    });
    expect(driftCreate.status).toBe(409);
    expect(driftCreate.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    const intent = c1.body.data.intent;

    // Duplicate concurrent POST /approve with same Idempotency-Key
    const approveBody = JSON.stringify({
      expectedPayloadDigest: intent.payloadDigest,
      expectedVersion: intent.version,
    });
    const [a1, a2] = await Promise.all([
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.approver}`,
          'content-type': 'application/json',
          'idempotency-key': 'dup-approve-key',
        },
        body: approveBody,
      }),
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/approve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.approver}`,
          'content-type': 'application/json',
          'idempotency-key': 'dup-approve-key',
        },
        body: approveBody,
      }),
    ]);
    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);
    expect(a1.body.data.approval.id).toBe(a2.body.data.approval.id);
    expect([a1.body.replayed, a2.body.replayed].sort()).toEqual([false, true]);

    // Duplicate POST /submit (same key AND distinct keys) produces only ONE queued submit job & transfer
    const [s1, s2, s3] = await Promise.all([
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.submitter}`,
          'content-type': 'application/json',
          'idempotency-key': 'dup-submit-key-a',
        },
        body: '{}',
      }),
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.submitter}`,
          'content-type': 'application/json',
          'idempotency-key': 'dup-submit-key-a',
        },
        body: '{}',
      }),
      jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.submitter}`,
          'content-type': 'application/json',
          'idempotency-key': 'dup-submit-key-b',
        },
        body: '{}',
      }),
    ]);

    expect([s1.status, s2.status, s3.status].filter((s) => s === 202)).toHaveLength(1);
    expect(new Set([s1.body.data.job.id, s2.body.data.job.id, s3.body.data.job.id]).size).toBe(1);

    const worker = new TreasuryWorker({
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
    });
    while ((await worker.processOnce()).claimed) {
      // drain queue
    }

    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(25_000_000n);
  });

  it('coordinates concurrent workers without duplicate claims and recovers across worker termination & bounded retries', async () => {
    const env = await setupPhase2Stack({ autoMine: true, finalityConfirmations: 1 });
    const amount = 10_000_000n;

    async function createApproveAndQueue(key: string, recipient: EvmAddress) {
      const c = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.creator}`,
          'content-type': 'application/json',
          'idempotency-key': `w-create-${key}`,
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
          'idempotency-key': `w-approve-${key}`,
        },
        body: JSON.stringify({ expectedPayloadDigest: intent.payloadDigest, expectedVersion: intent.version }),
      });
      const s = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.tokens.submitter}`,
          'content-type': 'application/json',
          'idempotency-key': `w-submit-${key}`,
        },
        body: '{}',
      });
      return { intentId: intent.id as string, jobId: s.body.data.job.id as string };
    }

    // 1. Concurrent workers processing 3 queued intents simultaneously
    const p1 = await createApproveAndQueue('conc-1', RECIPIENT_A);
    const p2 = await createApproveAndQueue('conc-2', RECIPIENT_A);
    const p3 = await createApproveAndQueue('conc-3', RECIPIENT_B);

    const workerA = new TreasuryWorker({
      workerId: 'worker_a',
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
      pollIntervalMs: 10,
      reconcilePollDelayMs: 5,
    });
    const workerB = new TreasuryWorker({
      workerId: 'worker_b',
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
      pollIntervalMs: 10,
      reconcilePollDelayMs: 5,
    });

    workerA.start();
    workerB.start();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const statuses = await Promise.all(
        [p1.intentId, p2.intentId, p3.intentId].map(async (id) => {
          const r = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${id}`, {
            headers: { authorization: `Bearer ${env.tokens.creator}` },
          });
          return r.body.data.intent.status;
        }),
      );
      if (statuses.every((s) => s === 'finalized')) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    await workerA.stop();
    await workerB.stop();

    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(20_000_000n);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_B)).toBe(10_000_000n);

    // 2. Worker crash after RPC broadcast BEFORE job completion -> lease expiration -> recovery without duplicate transfer
    const crashItem = await createApproveAndQueue('crash-after-send', RECIPIENT_B);
    const crashingWorker = new TreasuryWorker({
      workerId: 'worker_crash',
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
      beforeCompleteSubmissionHook: async () => {
        throw new SimulatedWorkerTerminationError('after_broadcast_before_job_complete');
      },
    });

    await expect(crashingWorker.processOnce()).rejects.toThrow(SimulatedWorkerTerminationError);

    // Job stays claimed in DB while intent is already 'submitted'
    const jobAfterCrash = await env.jobQueue.getJobById('tenant_alpha', crashItem.jobId);
    expect(jobAfterCrash?.status).toBe('claimed');
    expect((await env.paymentService.getPaymentIntent('tenant_alpha', crashItem.intentId)).status).toBe('submitted');

    await expireWorkerLease(env.db, crashItem.jobId, crashingWorker.workerId);
    const recoveryWorker = new TreasuryWorker({
      workerId: 'worker_recover',
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
    });
    const recTick1 = await recoveryWorker.processOnce();
    expect(recTick1.outcome).toBe('submission_completed');
    const recTick2 = await recoveryWorker.processOnce();
    expect(recTick2.outcome).toBe('reconcile_terminal');

    expect((await env.paymentService.getPaymentIntent('tenant_alpha', crashItem.intentId)).status).toBe('finalized');
    // RECIPIENT_B increased by exact 1 * amount (10M -> 20M total)
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_B)).toBe(20_000_000n);
  });

  it('applies bounded retries and dead-letters persistent failures', async () => {
    let failGetTxCount = true;
    const env = await setupPhase2Stack({
      rpcOverride: (base) => ({
        getChainId: () => base.getChainId(),
        getBlockNumber: () => base.getBlockNumber(),
        getFeeData: () => base.getFeeData(),
        estimateGas: (tx) => base.estimateGas(tx),
        sendRawTransaction: (raw) => base.sendRawTransaction(raw),
        getTransactionByHash: (h) => base.getTransactionByHash(h),
        getTransactionReceipt: (h) => base.getTransactionReceipt(h),
        readErc20Balance: (t, o) => base.readErc20Balance(t, o),
        getTransactionCount: async (addr, tag) => {
          if (failGetTxCount) {
            throw new Error('Simulated persistent RPC node outage');
          }
          return base.getTransactionCount(addr, tag);
        },
      }),
    });

    const c = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'dlq-create-1',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '5000000',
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
        'idempotency-key': 'dlq-approve-1',
      },
      body: JSON.stringify({ expectedPayloadDigest: intent.payloadDigest, expectedVersion: intent.version }),
    });
    const s = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.submitter}`,
        'content-type': 'application/json',
        'idempotency-key': 'dlq-submit-1',
      },
      body: '{}',
    });
    const jobId = s.body.data.job.id as string;

    const worker = new TreasuryWorker({
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
      baseRetryDelayMs: 5,
    });

    // Attempt 1 -> retried
    const t1 = await worker.processOnce();
    expect(t1.outcome).toBe('retried');
    await new Promise((r) => setTimeout(r, 10));

    // Attempt 2 -> retried
    const t2 = await worker.processOnce();
    expect(t2.outcome).toBe('retried');
    await new Promise((r) => setTimeout(r, 20));

    // Attempt 3 (max_attempts = 3) -> dead_lettered
    const t3 = await worker.processOnce();
    expect(t3.outcome).toBe('dead_lettered');

    // Subsequent tick does not retry dead-lettered job
    const t4 = await worker.processOnce();
    expect(t4.outcome).toBe('idle');

    const deadJob = await env.jobQueue.getJobById('tenant_alpha', jobId);
    expect(deadJob?.status).toBe('dead_lettered');
    expect(deadJob?.attemptCount).toBe(3);
    expect(deadJob?.lastErrorMessage).toContain('Simulated persistent RPC node outage');

    const outbox = await env.paymentService.listOutboxEvents('tenant_alpha', jobId);
    expect(outbox.some((e) => e.eventType === 'worker_job.dead_lettered')).toBe(true);
    failGetTxCount = false;
  });

  it('completes 12+ confirmation reconciliation polls without exhausting retry attempts', async () => {
    const env = await setupPhase2Stack({ autoMine: false, finalityConfirmations: 12 });

    const c = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'pglite-12-polls-c',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '30000000',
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
        'idempotency-key': 'pglite-12-polls-a',
      },
      body: JSON.stringify({ expectedPayloadDigest: intent.payloadDigest, expectedVersion: intent.version }),
    });
    await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.submitter}`,
        'content-type': 'application/json',
        'idempotency-key': 'pglite-12-polls-s',
      },
      body: '{}',
    });

    const worker = new TreasuryWorker({
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
      reconcilePollDelayMs: 0,
    });

    expect((await worker.processOnce()).outcome).toBe('submission_completed');

    // Poll while pending in mempool + 11 individual block confirmations (12 polls > maxAttempts=3)
    const mempoolPoll = await worker.processOnce();
    expect(mempoolPoll.outcome).toBe('reconcile_rescheduled');
    expect(mempoolPoll.job?.pollCount).toBe(1);
    expect(mempoolPoll.job?.attemptCount).toBe(0);

    for (let i = 1; i <= 11; i++) {
      await env.chain.mineBlocks(1);
      const tick = await worker.processOnce();
      expect(tick.outcome).toBe('reconcile_rescheduled');
      expect(tick.job?.pollCount).toBe(i + 1);
      expect(tick.job?.attemptCount).toBe(0);
    }

    await env.chain.mineBlocks(1);
    const finTick = await worker.processOnce();
    expect(finTick.outcome).toBe('reconcile_terminal');
    expect((await env.paymentService.getPaymentIntent('tenant_alpha', intent.id)).status).toBe('finalized');
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(30_000_000n);
  });

  it('rejects incorrect signer responses via independent raw signed transaction validation', async () => {
    const treasuryAccount = privateKeyToAccount(TREASURY_KEY);
    let sendCalls = 0;
    const tamperedSigner: ExternalSignerAdapter = {
      getSignerAddress: async () => TREASURY_ADDRESS,
      async signTransaction(req: SignTransactionRequest) {
        const badCalldata = normalizeHexBytes(
          encodeFunctionData({
            abi: ERC20_TRANSFER_ABI,
            functionName: 'transfer',
            args: [getAddress(RECIPIENT_B), req.maxFeePerGas === 0n ? 0n : 50_000_000n],
          }),
        );
        const raw = await treasuryAccount.signTransaction({
          type: 'eip1559',
          chainId: req.chainId,
          nonce: Number(req.nonce),
          to: getAddress(req.to),
          value: req.value,
          data: badCalldata,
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
      },
    };

    const env = await setupPhase2Stack({
      signerOverride: tamperedSigner,
      rpcOverride: (base) => ({
        getChainId: () => base.getChainId(),
        getBlockNumber: () => base.getBlockNumber(),
        getTransactionCount: (a, t) => base.getTransactionCount(a, t),
        getFeeData: () => base.getFeeData(),
        estimateGas: (tx) => base.estimateGas(tx),
        sendRawTransaction: async (raw) => {
          sendCalls += 1;
          return base.sendRawTransaction(raw);
        },
        getTransactionByHash: (h) => base.getTransactionByHash(h),
        getTransactionReceipt: (h) => base.getTransactionReceipt(h),
        readErc20Balance: (t, o) => base.readErc20Balance(t, o),
      }),
    });

    const c = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'pglite-bad-signer-c',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '15000000',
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
        'idempotency-key': 'pglite-bad-signer-a',
      },
      body: JSON.stringify({ expectedPayloadDigest: intent.payloadDigest, expectedVersion: intent.version }),
    });
    const s = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.submitter}`,
        'content-type': 'application/json',
        'idempotency-key': 'pglite-bad-signer-s',
      },
      body: '{}',
    });

    const worker = new TreasuryWorker({
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
    });
    const tick = await worker.processOnce();
    expect(tick.outcome).toBe('dead_lettered');
    const deadJob = await env.jobQueue.getJobById('tenant_alpha', s.body.data.job.id);
    expect(deadJob?.lastErrorCode).toBe('SIGNER_BOUNDARY_ERROR');
    expect(sendCalls).toBe(0);
    expect(await env.broadcaster.listSigningRequests('tenant_alpha', intent.id)).toHaveLength(0);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_B)).toBe(0n);

    await expect(
      env.broadcaster.submitPaymentIntent({
        tenantId: 'tenant_alpha',
        paymentIntentId: intent.id,
        resumeCrashed: true,
      }),
    ).rejects.toThrow(SignerBoundaryError);
  });

  it('fences stalled worker upon lease expiry while second active worker completes the payment cleanly', async () => {
    let releaseStall!: () => void;
    const stallGate = new Promise<void>((res) => {
      releaseStall = res;
    });
    let enteredStall!: () => void;
    const inStall = new Promise<void>((res) => {
      enteredStall = res;
    });

    const env = await setupPhase2Stack({
      autoMine: true,
      finalityConfirmations: 1,
      broadcasterHooks: {
        beforeBroadcastHook: async () => {
          enteredStall();
          await stallGate;
        },
      },
    });

    const c = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.creator}`,
        'content-type': 'application/json',
        'idempotency-key': 'pglite-lease-exp-c',
      },
      body: JSON.stringify({
        walletId: env.wallet.id,
        chainId: 31337,
        tokenAddress: env.tokenAddress,
        recipient: RECIPIENT_A,
        amount: '18000000',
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
        'idempotency-key': 'pglite-lease-exp-a',
      },
      body: JSON.stringify({ expectedPayloadDigest: intent.payloadDigest, expectedVersion: intent.version }),
    });
    const s = await jsonFetch(`${env.api.baseUrl}/v1/payment-intents/${intent.id}/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.tokens.submitter}`,
        'content-type': 'application/json',
        'idempotency-key': 'pglite-lease-exp-s',
      },
      body: '{}',
    });

    const workerA = new TreasuryWorker({
      workerId: 'pglite_worker_stalled',
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: env.broadcaster,
      recovery: env.recovery,
      enableLeaseHeartbeat: false,
    });

    // Worker B uses a clean broadcaster without Worker A's stall hook
    const cleanBroadcaster = new PaymentBroadcaster({
      db: env.db,
      paymentService: env.paymentService,
      nonceCoordinator: new NonceCoordinator(),
      signer: env.signer,
      rpc: env.rpc,
    });
    const workerB = new TreasuryWorker({
      workerId: 'pglite_worker_active',
      queue: env.jobQueue,
      paymentService: env.paymentService,
      broadcaster: cleanBroadcaster,
      recovery: env.recovery,
      pollIntervalMs: 10,
      reconcilePollDelayMs: 10,
    });

    const workerAPromise = workerA.processOnce();
    cleanups.push(async () => {
      releaseStall();
      await workerAPromise;
    });
    expect(await Promise.race([inStall, workerAPromise])).toBeUndefined();
    await expireWorkerLease(env.db, s.body.data.job.id, workerA.workerId);
    workerB.start();
    cleanups.push(() => workerB.stop());

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const pi = await env.paymentService.getPaymentIntent('tenant_alpha', intent.id);
      if (pi.status === 'finalized') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    releaseStall();
    const resA = await workerAPromise;
    await workerB.stop();

    expect(resA.outcome).toBe('fenced');
    const finalJob = await env.jobQueue.getJobById('tenant_alpha', s.body.data.job.id);
    expect(finalJob?.status).toBe('completed');
    expect(finalJob?.claimedBy).toBe('pglite_worker_active');
    expect(finalJob?.leaseEpoch).toBe(2);
    expect(await env.broadcaster.listBroadcastAttempts('tenant_alpha', intent.id)).toHaveLength(1);
    expect(await env.rpc.readErc20Balance(env.tokenAddress, RECIPIENT_A)).toBe(18_000_000n);
  });
});
