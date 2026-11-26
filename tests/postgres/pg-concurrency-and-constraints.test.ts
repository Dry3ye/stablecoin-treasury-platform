import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  IdempotencyConflictError,
  type EvmAddress,
} from '@stp/contracts';
import {
  EdrEvmRpcAdapter,
  LedgerService,
  LocalEvmChain,
  LocalTestExternalSigner,
  NonceCoordinator,
  PaymentBroadcaster,
  PaymentIntentService,
  BroadcastRecoveryService,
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
const RECIPIENT_B = '0x90f79bf6eb2c4f870365e785982e1f101e93b906' as EvmAddress;
const TOKEN_OTHER = '0x2222222222222222222222222222222222222222' as EvmAddress;

describe('Real PostgreSQL: migrations, multi-connection concurrency, and SQL constraint enforcement', () => {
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

  async function setupIsolatedPg() {
    const iso = await cluster.createIsolatedDatabase({ migrate: true });
    openDbs.push(iso);
    return iso;
  }

  it('applies all migrations to real PostgreSQL and proves distinct TCP backend connections', async () => {
    const iso = await setupIsolatedPg();
    const connA = iso.openSeparateConnection();
    const connB = iso.openSeparateConnection();

    const versionRes = await connA.query<{ version: string }>(`SELECT version() AS version`);
    expect(versionRes.rows[0]?.version).toMatch(/PostgreSQL/i);

    const migRes = await connA.query<{ version: string }>(
      `SELECT version FROM schema_migrations ORDER BY version ASC`,
    );
    expect(migRes.rows.map((r) => r.version)).toEqual([
      '001_phase1_foundation.sql',
      '002_cross_tenant_hardening.sql',
      '003_phase2_auth_and_worker_queue.sql',
      '004_worker_lease_hardening.sql',
    ]);

    // Hold two concurrent explicit transactions so two distinct PostgreSQL backend PIDs are active simultaneously
    const [pidA, pidB] = await Promise.all([
      connA.transaction(async (tx) => {
        const res = await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
        await new Promise((r) => setTimeout(r, 40));
        return res.rows[0]!.pid;
      }),
      connB.transaction(async (tx) => {
        const res = await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
        await new Promise((r) => setTimeout(r, 40));
        return res.rows[0]!.pid;
      }),
    ]);

    expect(pidA).not.toBe(pidB);
  });

  it('handles simultaneous submissions across separate DB connections: identical idempotency keys, conflicting payloads, and shared-signer nonce allocation', async () => {
    const iso = await setupIsolatedPg();
    const connA = iso.openSeparateConnection();
    const connB = iso.openSeparateConnection();
    const connC = iso.openSeparateConnection();

    const chain = await LocalEvmChain.start({
      chainId: 31337,
      autoMine: true,
      fundedAccounts: [
        { address: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', balanceWei: 100n * 10n ** 18n },
        { address: TREASURY_ADDRESS, balanceWei: 100n * 10n ** 18n },
      ],
    });
    const { tokenAddress } = await chain.deployMockUsdc({
      deployerPrivateKey: DEPLOYER_KEY,
      initialHolder: TREASURY_ADDRESS,
      initialSupply: 1_000_000_000n,
    });

    const svcA = new PaymentIntentService(connA);
    const svcB = new PaymentIntentService(connB);
    const svcC = new PaymentIntentService(connC);

    await svcA.registerWallet({
      id: 'wal_pg_conc',
      tenantId: 'tenant_pg',
      label: 'PG Concurrent Signer',
      address: TREASURY_ADDRESS,
      signerKeyId: 'signer_1',
    });
    await svcA.registerSupportedAsset({
      tenantId: 'tenant_pg',
      chainId: 31337,
      tokenAddress,
      symbol: 'USDC',
      name: 'Mock USDC',
      decimals: 6,
      finalityConfirmations: 1,
    });

    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    const sharedPayload = {
      tenantId: 'tenant_pg',
      walletId: 'wal_pg_conc',
      chainId: 31337,
      tokenAddress,
      recipient: RECIPIENT_A,
      amount: 10_000_000n,
      feePolicy: {
        maxFeePerGasWei: 20_000_000_000n,
        maxPriorityFeePerGasWei: 2_000_000_000n,
        gasLimit: 120_000n,
      },
      expiresAt,
      createdBy: 'operator_1',
      idempotencyKey: 'pg-concurrent-idem-1',
    };

    // 1. Simultaneous identical idempotency key from 3 separate TCP PostgreSQL connections
    const createResults = await Promise.all([
      svcA.createPaymentIntent(sharedPayload),
      svcB.createPaymentIntent(sharedPayload),
      svcC.createPaymentIntent(sharedPayload),
    ]);
    const uniqueIds = new Set(createResults.map((r) => r.intent.id));
    expect(uniqueIds.size).toBe(1);
    expect(createResults.filter((r) => r.created).length).toBe(1);
    expect(createResults.filter((r) => !r.created).length).toBe(2);

    // 2. Simultaneous conflicting payloads reusing an idempotency key across separate connections
    const conflictResults = await Promise.allSettled([
      svcA.createPaymentIntent({
        ...sharedPayload,
        idempotencyKey: 'pg-concurrent-conflict-1',
        amount: 25_000_000n,
      }),
      svcB.createPaymentIntent({
        ...sharedPayload,
        idempotencyKey: 'pg-concurrent-conflict-1',
        amount: 35_000_000n,
      }),
    ]);
    const fulfilled = conflictResults.filter((r) => r.status === 'fulfilled');
    const rejected = conflictResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(IdempotencyConflictError);

    // 3. Simultaneous broadcast submissions across separate DB connections for 3 distinct intents sharing 1 signer
    const rpc = new EdrEvmRpcAdapter(chain);
    const signer = new LocalTestExternalSigner({ signer_1: TREASURY_KEY });
    const nonceCoordinator = new NonceCoordinator();

    const broadcasterA = new PaymentBroadcaster({ db: connA, paymentService: svcA, nonceCoordinator, signer, rpc });
    const broadcasterB = new PaymentBroadcaster({ db: connB, paymentService: svcB, nonceCoordinator, signer, rpc });
    const broadcasterC = new PaymentBroadcaster({ db: connC, paymentService: svcC, nonceCoordinator, signer, rpc });

    const intents = [];
    for (let i = 0; i < 3; i++) {
      const { intent } = await svcA.createPaymentIntent({
        ...sharedPayload,
        recipient: i % 2 === 0 ? RECIPIENT_A : RECIPIENT_B,
        amount: BigInt((i + 1) * 5_000_000),
        idempotencyKey: `pg-multi-intent-${i}`,
      });
      const pending = await svcA.submitForApproval('tenant_pg', intent.id, intent.version);
      const { intent: approved } = await svcA.approvePaymentIntent({
        tenantId: 'tenant_pg',
        paymentIntentId: pending.id,
        approverId: 'approver_1',
        expectedPayloadDigest: pending.payloadDigest,
        expectedVersion: pending.version,
      });
      intents.push(approved);
    }

    // Disable automine during concurrent multi-connection broadcasts so EDR's mempool
    // accepts nonces [0, 1, 2] regardless of which goroutine/promise hits RPC first.
    await chain.setAutoMine(false);
    const submitResults = await Promise.all([
      broadcasterA.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intents[0]!.id }),
      broadcasterB.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intents[1]!.id }),
      broadcasterC.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: intents[2]!.id }),
    ]);
    await chain.mineBlocks(1);
    await chain.setAutoMine(true);

    expect(submitResults.every((r) => r.disposition === 'submitted')).toBe(true);
    const allocatedNonces = submitResults
      .map((r) => r.signingRequest!.nonce)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(allocatedNonces).toEqual([0n, 1n, 2n]);

    // Verify simultaneous duplicate submission for ONE intent across connA & connB produces 1 tx only
    const { intent: dupDraft } = await svcA.createPaymentIntent({
      ...sharedPayload,
      recipient: RECIPIENT_B,
      amount: 1_000_000n,
      idempotencyKey: 'pg-dup-submit-intent',
    });
    const dupPending = await svcA.submitForApproval('tenant_pg', dupDraft.id, dupDraft.version);
    const { intent: dupApproved } = await svcA.approvePaymentIntent({
      tenantId: 'tenant_pg',
      paymentIntentId: dupPending.id,
      approverId: 'approver_1',
      expectedPayloadDigest: dupPending.payloadDigest,
      expectedVersion: dupPending.version,
    });

    const dupResults = await Promise.all([
      broadcasterA.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: dupApproved.id }),
      broadcasterB.submitPaymentIntent({ tenantId: 'tenant_pg', paymentIntentId: dupApproved.id }),
    ]);
    expect(dupResults.filter((r) => r.disposition === 'submitted')).toHaveLength(1);
    expect(dupResults.filter((r) => r.replayed)).toHaveLength(1);

    const ledger = new LedgerService(iso.db);
    const recovery = new BroadcastRecoveryService(iso.db, svcA, ledger, nonceCoordinator, rpc);
    for (const intent of [...intents, dupApproved]) {
      const rec = await recovery.reconcilePaymentIntent({
        tenantId: 'tenant_pg',
        paymentIntentId: intent.id,
      });
      expect(rec.intent.status).toBe('finalized');
    }

    // Exact on-chain ERC-20 balances confirm zero duplicate or lost transfers:
    // RECIPIENT_A: intent[0]=5M + intent[2]=15M = 20M
    // RECIPIENT_B: intent[1]=10M + dupApproved=1M = 11M
    expect(await rpc.readErc20Balance(tokenAddress, RECIPIENT_A)).toBe(20_000_000n);
    expect(await rpc.readErc20Balance(tokenAddress, RECIPIENT_B)).toBe(11_000_000n);
  });

  it('rejects unbalanced journals, mixed assets, journal mutation, and cross-tenant references directly in PostgreSQL', async () => {
    const iso = await setupIsolatedPg();
    const db = iso.db;
    const svc = new PaymentIntentService(db);
    const ledger = new LedgerService(db);

    const TOKEN_A = '0x1111111111111111111111111111111111111111' as EvmAddress;

    // Seed two isolated tenants: tenant_a and tenant_b
    const walA = await svc.registerWallet({
      id: 'wal_tenant_a',
      tenantId: 'tenant_a',
      label: 'Tenant A Wallet',
      address: TREASURY_ADDRESS,
      signerKeyId: 'key_a',
    });
    const walB = await svc.registerWallet({
      id: 'wal_tenant_b',
      tenantId: 'tenant_b',
      label: 'Tenant B Wallet',
      address: RECIPIENT_A,
      signerKeyId: 'key_b',
    });

    await svc.registerSupportedAsset({
      tenantId: 'tenant_a',
      chainId: 31337,
      tokenAddress: TOKEN_A,
      symbol: 'USDC',
      name: 'Mock USDC',
      decimals: 6,
      finalityConfirmations: 1,
    });
    await svc.registerSupportedAsset({
      tenantId: 'tenant_b',
      chainId: 31337,
      tokenAddress: TOKEN_A,
      symbol: 'USDC',
      name: 'Mock USDC',
      decimals: 6,
      finalityConfirmations: 1,
    });

    const acctsATokenA = await ledger.ensureStandardWalletAccounts({
      tenantId: 'tenant_a',
      walletId: walA.id,
      chainId: 31337,
      tokenAddress: TOKEN_A,
    });
    const acctsATokenB = await ledger.ensureStandardWalletAccounts({
      tenantId: 'tenant_a',
      walletId: walA.id,
      chainId: 31337,
      tokenAddress: TOKEN_OTHER,
    });
    await ledger.ensureStandardWalletAccounts({
      tenantId: 'tenant_b',
      walletId: walB.id,
      chainId: 31337,
      tokenAddress: TOKEN_A,
    });

    const validPosted = await ledger.postJournalEntry({
      tenantId: 'tenant_a',
      chainId: 31337,
      tokenAddress: TOKEN_A,
      postingTier: 'finalized',
      referenceType: 'funding',
      referenceId: 'fund_a_1',
      description: 'Valid baseline journal entry',
      idempotencyKey: 'pg-baseline-a-1',
      lines: [
        { accountId: acctsATokenA.walletAssetAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'debit', amount: 1000n },
        { accountId: acctsATokenA.capitalAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'credit', amount: 1000n },
      ],
    });

    // A. Unbalanced journals rejected directly by PostgreSQL deferred constraint trigger
    await expect(
      db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO journal_entries (id, tenant_id, chain_id, token_address, posting_tier, reference_type, reference_id, description, idempotency_key)
           VALUES ('je_unbal_1', 'tenant_a', 31337, $1, 'finalized', 'raw', 'r1', 'unbalanced', 'raw-unbal-1')`,
          [TOKEN_A],
        );
        await tx.query(
          `INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, chain_id, token_address, side, amount)
           VALUES
             ('jl_unbal_1', 'tenant_a', 'je_unbal_1', $1, 31337, $2, 'debit', 500),
             ('jl_unbal_2', 'tenant_a', 'je_unbal_1', $3, 31337, $2, 'credit', 499)`,
          [acctsATokenA.walletAssetAccount.id, TOKEN_A, acctsATokenA.capitalAccount.id],
        );
      }),
    ).rejects.toThrow(/Unbalanced journal entry/);

    // Single-line journal entry rejected at COMMIT
    await expect(
      db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO journal_entries (id, tenant_id, chain_id, token_address, posting_tier, reference_type, reference_id, description, idempotency_key)
           VALUES ('je_single_1', 'tenant_a', 31337, $1, 'finalized', 'raw', 'r2', 'single line', 'raw-single-1')`,
          [TOKEN_A],
        );
        await tx.query(
          `INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, chain_id, token_address, side, amount)
           VALUES ('jl_single_1', 'tenant_a', 'je_single_1', $1, 31337, $2, 'debit', 100)`,
          [acctsATokenA.walletAssetAccount.id, TOKEN_A],
        );
      }),
    ).rejects.toThrow(/expected at least 2 lines/);

    // B. Mixed assets rejected directly by PostgreSQL composite FKs
    await expect(
      db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO journal_entries (id, tenant_id, chain_id, token_address, posting_tier, reference_type, reference_id, description, idempotency_key)
           VALUES ('je_mix_1', 'tenant_a', 31337, $1, 'finalized', 'raw', 'r3', 'mixed asset', 'raw-mix-1')`,
          [TOKEN_A],
        );
        await tx.query(
          `INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, chain_id, token_address, side, amount)
           VALUES ('jl_mix_1', 'tenant_a', 'je_mix_1', $1, 31337, $2, 'debit', 100)`,
          [acctsATokenB.walletAssetAccount.id, TOKEN_OTHER],
        );
      }),
    ).rejects.toThrow(/foreign key constraint/i);

    // Cross-asset reversal header rejected by fk_journal_entries_reverses_same_tenant_asset
    await expect(
      db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO journal_entries (id, tenant_id, chain_id, token_address, posting_tier, reference_type, reference_id, reverses_entry_id, description, idempotency_key)
           VALUES ('je_cross_asset_rev', 'tenant_a', 31337, $1, 'finalized', 'reversal', 'r4', $2, 'cross asset rev', 'raw-cross-asset-rev')`,
          [TOKEN_OTHER, validPosted.entry.id],
        );
      }),
    ).rejects.toThrow(/fk_journal_entries_reverses_same_tenant_asset/i);

    // C. Journal mutation (UPDATE / DELETE on entries or lines) rejected directly by PostgreSQL triggers
    await expect(
      db.query(`UPDATE journal_entries SET description = 'tampered' WHERE id = $1`, [validPosted.entry.id]),
    ).rejects.toThrow(/Ledger immutability violation/);

    await expect(
      db.query(`DELETE FROM journal_entries WHERE id = $1`, [validPosted.entry.id]),
    ).rejects.toThrow(/Ledger immutability violation/);

    await expect(
      db.query(`UPDATE journal_lines SET amount = 9999 WHERE journal_entry_id = $1`, [validPosted.entry.id]),
    ).rejects.toThrow(/Ledger immutability violation/);

    await expect(
      db.query(`DELETE FROM journal_lines WHERE journal_entry_id = $1`, [validPosted.entry.id]),
    ).rejects.toThrow(/Ledger immutability violation/);

    // D. Cross-tenant foreign keys rejected directly across ALL domain tables
    // 1. payment_intents -> wallets cross-tenant
    await expect(
      db.query(
        `INSERT INTO payment_intents (
          id, tenant_id, wallet_id, chain_id, token_address, recipient, amount,
          fee_policy, expires_at, status, payload_digest, created_by
        ) VALUES (
          'pi_xt_1', 'tenant_b', 'wal_tenant_a', 31337, $1, $2, 100,
          '{"maxFeePerGasWei":"10","maxPriorityFeePerGasWei":"1","gasLimit":"21000"}'::jsonb,
          NOW() + INTERVAL '1 hour', 'draft', 'dig', 'op_b'
        )`,
        [TOKEN_A, RECIPIENT_B],
      ),
    ).rejects.toThrow(/foreign key constraint/i);

    // Create legitimate tenant_a intent + signing_request for downstream cross-tenant FK checks
    const { intent: intentA } = await svc.createPaymentIntent({
      tenantId: 'tenant_a',
      walletId: walA.id,
      chainId: 31337,
      tokenAddress: TOKEN_A,
      recipient: RECIPIENT_B,
      amount: 100n,
      feePolicy: { maxFeePerGasWei: 10n, maxPriorityFeePerGasWei: 1n, gasLimit: 21_000n },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      createdBy: 'op_a',
      idempotencyKey: 'xt-intent-a',
    });

    await db.query(
      `INSERT INTO signing_requests (
        id, tenant_id, payment_intent_id, signer_address, chain_id, nonce,
        payload_digest, tx_hash, signed_raw_tx, signed_tx_digest, signer_key_id, status
      ) VALUES (
        'sr_a_1', 'tenant_a', $1, $2, 31337, 0,
        'pdig', '0x' || repeat('a', 64), '0xdeadbeef', 'sdig', 'key_a', 'signed'
      )`,
      [intentA.id, TREASURY_ADDRESS],
    );

    // 2. approvals -> payment_intents cross-tenant
    await expect(
      db.query(
        `INSERT INTO approvals (id, tenant_id, payment_intent_id, approver_id, decision, payload_digest)
         VALUES ('apr_xt', 'tenant_b', $1, 'app_b', 'approved', $2)`,
        [intentA.id, intentA.payloadDigest],
      ),
    ).rejects.toThrow(/foreign key constraint/i);

    // 3. broadcast_attempts -> signing_requests cross-tenant (migration 002)
    await expect(
      db.query(
        `INSERT INTO broadcast_attempts (
          id, tenant_id, payment_intent_id, signing_request_id, attempt_number,
          tx_hash, nonce, max_fee_per_gas, max_priority_fee_per_gas, status
        ) VALUES (
          'ba_xt', 'tenant_b', $1, 'sr_a_1', 1,
          '0x' || repeat('b', 64), 0, 10, 1, 'persisted_before_broadcast'
        )`,
        [intentA.id],
      ),
    ).rejects.toThrow(/foreign key constraint/i);

    // 4. ledger_accounts -> wallets cross-tenant (migration 002)
    await expect(
      db.query(
        `INSERT INTO ledger_accounts (id, tenant_id, code, account_type, chain_id, token_address, wallet_id)
         VALUES ('la_xt', 'tenant_b', 'xt-code', 'asset', 31337, $1, 'wal_tenant_a')`,
        [TOKEN_A],
      ),
    ).rejects.toThrow(/fk_ledger_accounts_wallet_same_tenant/i);

    // 5. journal_entries.reverses_entry_id cross-tenant (migration 002)
    await expect(
      db.query(
        `INSERT INTO journal_entries (id, tenant_id, chain_id, token_address, posting_tier, reference_type, reference_id, reverses_entry_id, description, idempotency_key)
         VALUES ('je_xt_rev', 'tenant_b', 31337, $1, 'finalized', 'reversal', 'r_xt', $2, 'cross tenant rev', 'raw-xt-rev')`,
        [TOKEN_A, validPosted.entry.id],
      ),
    ).rejects.toThrow(/fk_journal_entries_reverses_same_tenant_asset/i);

    // 6. journal_lines -> journal_entries cross-tenant
    await expect(
      db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO journal_entries (id, tenant_id, chain_id, token_address, posting_tier, reference_type, reference_id, description, idempotency_key)
           VALUES ('je_b_1', 'tenant_b', 31337, $1, 'finalized', 'raw', 'rb1', 'tenant b', 'raw-b-1')`,
          [TOKEN_A],
        );
        await tx.query(
          `INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, chain_id, token_address, side, amount)
           VALUES ('jl_xt_1', 'tenant_b', 'je_b_1', $1, 31337, $2, 'debit', 100)`,
          [acctsATokenA.walletAssetAccount.id, TOKEN_A],
        );
      }),
    ).rejects.toThrow(/foreign key constraint/i);

    // 7. nonce_leases -> wallets cross-tenant (migration 002)
    await expect(
      db.query(
        `INSERT INTO nonce_leases (id, tenant_id, signer_address, chain_id, nonce, payment_intent_id, status)
         VALUES ('nl_xt', 'tenant_b', $1, 31337, 0, $2, 'active')`,
        [TREASURY_ADDRESS, intentA.id],
      ),
    ).rejects.toThrow(/foreign key constraint/i);
  });
});
