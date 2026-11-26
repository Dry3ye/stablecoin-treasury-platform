import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import {
  ReconciliationRequiredError,
  formatBaseUnits,
  parseDisplayAmountToBaseUnits,
  type EvmAddress,
} from '@stp/contracts';
import {
  BroadcastRecoveryService,
  EdrEvmRpcAdapter,
  FaultInjectableRpcAdapter,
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
import {
  startRealPostgresCluster,
  type IsolatedPostgresDatabase,
  type RealPostgresCluster,
} from '../tests/helpers/postgres-harness.js';

const DEPLOYER_TEST_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const TREASURY_SIGNER_TEST_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;

interface Fixture {
  fixtureVersion: string;
  chainId: number;
  token: { symbol: string; name: string; decimals: number; finalityConfirmations: number };
  initialTreasurySupplyBaseUnits: string;
  defaultFeePolicy: {
    maxFeePerGasWei: string;
    maxPriorityFeePerGasWei: string;
    gasLimit: string;
  };
  actors: {
    tenantId: string;
    operatorId: string;
    approverId: string;
    treasuryAddress: string;
    signerKeyId: string;
    recipientA: string;
    recipientB: string;
  };
  scenarios: Array<{
    id: string;
    description: string;
    amountDisplay: string;
    expectedAmountBaseUnits: string;
    recipientKey: 'recipientA' | 'recipientB';
    faultMode?: 'timeout_after_accept' | 'timeout_before_accept';
    expectedFinalStatus: string;
    expectedTransfersCount: number;
  }>;
}

interface ScenarioRunResult {
  id: string;
  passed: boolean;
  finalStatus: string;
  expectedFinalStatus: string;
  durationMs: number;
  gasUsed: string;
  duplicateSettlements: number;
  notes: string;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

async function main() {
  const fixturePath = resolve(process.cwd(), 'tests/fixtures/phase1-scenarios.v1.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture;

  const useRealPostgres =
    process.argv.includes('--postgres') ||
    process.env.PHASE1_EVIDENCE_DB === 'postgres' ||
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
    chainId: fixture.chainId,
    autoMine: true,
    fundedAccounts: [
      { address: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', balanceWei: 100n * 10n ** 18n },
      { address: fixture.actors.treasuryAddress, balanceWei: 100n * 10n ** 18n },
    ],
  });

  const initialSupply = BigInt(fixture.initialTreasurySupplyBaseUnits);
  const { tokenAddress } = await chain.deployMockUsdc({
    deployerPrivateKey: DEPLOYER_TEST_KEY,
    initialHolder: fixture.actors.treasuryAddress,
    initialSupply,
  });

  const rpc = new FaultInjectableRpcAdapter(new EdrEvmRpcAdapter(chain));
  const signer = new LocalTestExternalSigner({
    [fixture.actors.signerKeyId]: TREASURY_SIGNER_TEST_KEY,
  });
  const paymentService = new PaymentIntentService(db);
  const ledgerService = new LedgerService(db);
  const nonceCoordinator = new NonceCoordinator();

  const wallet = await paymentService.registerWallet({
    id: 'wal_phase1_eval',
    tenantId: fixture.actors.tenantId,
    label: 'Phase 1 Evaluation Wallet',
    address: fixture.actors.treasuryAddress,
    signerKeyId: fixture.actors.signerKeyId,
  });
  await paymentService.registerSupportedAsset({
    tenantId: fixture.actors.tenantId,
    chainId: fixture.chainId,
    tokenAddress,
    symbol: fixture.token.symbol,
    name: fixture.token.name,
    decimals: fixture.token.decimals,
    finalityConfirmations: fixture.token.finalityConfirmations,
  });

  const accounts = await ledgerService.ensureStandardWalletAccounts({
    tenantId: fixture.actors.tenantId,
    walletId: wallet.id,
    chainId: fixture.chainId,
    tokenAddress,
  });

  await ledgerService.postJournalEntry({
    tenantId: fixture.actors.tenantId,
    chainId: fixture.chainId,
    tokenAddress,
    postingTier: 'finalized',
    referenceType: 'genesis_funding',
    referenceId: 'eval_init',
    description: 'Initial MockUSDC treasury balance for Phase 1 evidence run',
    idempotencyKey: 'eval-init-001',
    lines: [
      {
        accountId: accounts.walletAssetAccount.id,
        chainId: fixture.chainId,
        tokenAddress,
        side: 'debit',
        amount: initialSupply,
      },
      {
        accountId: accounts.capitalAccount.id,
        chainId: fixture.chainId,
        tokenAddress,
        side: 'credit',
        amount: initialSupply,
      },
    ],
  });

  const broadcaster = new PaymentBroadcaster({
    db,
    paymentService,
    nonceCoordinator,
    signer,
    rpc,
  });
  const recovery = new BroadcastRecoveryService(
    db,
    paymentService,
    ledgerService,
    nonceCoordinator,
    rpc,
  );

  const results: ScenarioRunResult[] = [];
  let expectedSettledOutflow = 0n;

  for (const scn of fixture.scenarios) {
    const start = performance.now();
    const amount = parseDisplayAmountToBaseUnits(scn.amountDisplay, fixture.token.decimals);
    const recipient = fixture.actors[scn.recipientKey] as EvmAddress;
    const recipientBefore = await rpc.readErc20Balance(tokenAddress, recipient);

    const { intent: draft } = await paymentService.createPaymentIntent({
      tenantId: fixture.actors.tenantId,
      walletId: wallet.id,
      chainId: fixture.chainId,
      tokenAddress,
      recipient,
      amount,
      feePolicy: {
        maxFeePerGasWei: BigInt(fixture.defaultFeePolicy.maxFeePerGasWei),
        maxPriorityFeePerGasWei: BigInt(fixture.defaultFeePolicy.maxPriorityFeePerGasWei),
        gasLimit: BigInt(fixture.defaultFeePolicy.gasLimit),
      },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      createdBy: fixture.actors.operatorId,
      idempotencyKey: `eval-${scn.id}`,
    });

    const pending = await paymentService.submitForApproval(
      fixture.actors.tenantId,
      draft.id,
      draft.version,
    );
    const { intent: approved } = await paymentService.approvePaymentIntent({
      tenantId: fixture.actors.tenantId,
      paymentIntentId: pending.id,
      approverId: fixture.actors.approverId,
      expectedPayloadDigest: pending.payloadDigest,
      expectedVersion: pending.version,
    });

    if (scn.id === 'scn_05_same_nonce_replacement') {
      await chain.setAutoMine(false);
    }

    if (scn.faultMode) {
      rpc.enqueueSendFault(scn.faultMode);
    }

    if (scn.id === 'scn_02_duplicate_submit_concurrency') {
      await Promise.all([
        broadcaster.submitPaymentIntent({ tenantId: fixture.actors.tenantId, paymentIntentId: approved.id }),
        broadcaster.submitPaymentIntent({ tenantId: fixture.actors.tenantId, paymentIntentId: approved.id }),
        broadcaster.submitPaymentIntent({ tenantId: fixture.actors.tenantId, paymentIntentId: approved.id }),
      ]);
    } else {
      const submitRes = await broadcaster.submitPaymentIntent({
        tenantId: fixture.actors.tenantId,
        paymentIntentId: approved.id,
      });
      if (scn.faultMode) {
        let blockedBlindRetry = false;
        try {
          await broadcaster.submitPaymentIntent({
            tenantId: fixture.actors.tenantId,
            paymentIntentId: approved.id,
          });
        } catch (err) {
          if (err instanceof ReconciliationRequiredError) {
            blockedBlindRetry = true;
          }
        }
        if (!blockedBlindRetry) {
          throw new Error(`Expected blind retry to be blocked in ${scn.id}`);
        }
        if (submitRes.intent.status !== 'unknown') {
          throw new Error(`Expected unknown status after fault in ${scn.id}`);
        }
      }
    }

    if (scn.id === 'scn_05_same_nonce_replacement') {
      await broadcaster.replacePaymentTransaction({
        tenantId: fixture.actors.tenantId,
        paymentIntentId: approved.id,
        newMaxFeePerGasWei: 8_000_000_000n,
        newMaxPriorityFeePerGasWei: 2_000_000_000n,
      });
      await chain.setAutoMine(true);
    }

    await chain.mineBlocks(fixture.token.finalityConfirmations);
    let rec = await recovery.reconcilePaymentIntent({
      tenantId: fixture.actors.tenantId,
      paymentIntentId: approved.id,
    });
    if (rec.intent.status === 'included') {
      await chain.mineBlocks(fixture.token.finalityConfirmations);
      rec = await recovery.reconcilePaymentIntent({
        tenantId: fixture.actors.tenantId,
        paymentIntentId: approved.id,
      });
    }

    const recipientAfter = await rpc.readErc20Balance(tokenAddress, recipient);
    const delta = recipientAfter - recipientBefore;
    const expectedDelta = scn.expectedTransfersCount === 1 ? amount : 0n;
    if (scn.expectedFinalStatus === 'finalized') {
      expectedSettledOutflow += amount;
    }

    const duplicateSettlements =
      expectedDelta > 0n && delta > expectedDelta ? Number(delta / expectedDelta) - 1 : 0;

    const elapsedMs = Number((performance.now() - start).toFixed(2));
    const passed =
      rec.intent.status === scn.expectedFinalStatus &&
      delta === expectedDelta &&
      duplicateSettlements === 0;

    results.push({
      id: scn.id,
      passed,
      finalStatus: rec.intent.status,
      expectedFinalStatus: scn.expectedFinalStatus,
      durationMs: elapsedMs,
      gasUsed: (rec.winningAttempt?.gasUsed ?? 0n).toString(),
      duplicateSettlements,
      notes: `onChainDelta=${formatBaseUnits(delta, fixture.token.decimals)} ${fixture.token.symbol}`,
    });
  }

  const onChainTreasury = await rpc.readErc20Balance(tokenAddress, wallet.address);
  const ledgerTreasury = await ledgerService.getWalletAssetBalances({
    tenantId: fixture.actors.tenantId,
    walletId: wallet.id,
    chainId: fixture.chainId,
    tokenAddress,
  });
  const ledgerAudit = await ledgerService.verifyAllEntriesBalanced(fixture.actors.tenantId);
  const unexplainedDifference = onChainTreasury - ledgerTreasury.finalizedBalance;

  const durations = results.map((r) => r.durationMs).sort((a, b) => a - b);
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  const report = {
    evaluatedAt: new Date().toISOString(),
    fixtureVersion: fixture.fixtureVersion,
    environment: {
      chainId: fixture.chainId,
      tokenAddress,
      tokenSymbol: fixture.token.symbol,
      tokenDecimals: fixture.token.decimals,
      finalityConfirmations: fixture.token.finalityConfirmations,
      databaseDialect: db.dialect,
      databaseEngine,
      postgresVersion,
      evmRuntime: '@nomicfoundation/edr',
    },
    summary: {
      totalScenarios: results.length,
      passedScenarios: passedCount,
      failedScenarios: failedCount,
      duplicateSettlementCount: results.reduce((sum, r) => sum + r.duplicateSettlements, 0),
      unbalancedJournalEntryCount: ledgerAudit.unbalancedEntryIds.length,
      totalJournalEntriesPosted: ledgerAudit.totalEntries,
      unexplainedDifferenceBaseUnits: unexplainedDifference.toString(),
      p50ScenarioLatencyMs: percentile(durations, 50),
      p95ScenarioLatencyMs: percentile(durations, 95),
      treasuryOpeningBaseUnits: initialSupply.toString(),
      treasuryExpectedOutflowBaseUnits: expectedSettledOutflow.toString(),
      treasuryOnChainClosingBaseUnits: onChainTreasury.toString(),
      treasuryLedgerFinalizedClosingBaseUnits: ledgerTreasury.finalizedBalance.toString(),
      treasuryLedgerProvisionalClosingBaseUnits: ledgerTreasury.provisionalBalance.toString(),
    },
    scenarios: results,
  };

  console.log(JSON.stringify(report, null, 2));
  if (pgCluster) {
    await pgIso?.close();
    await pgCluster.stop();
  } else {
    await db.close();
  }

  if (
    failedCount > 0 ||
    ledgerAudit.unbalancedEntryIds.length > 0 ||
    unexplainedDifference !== 0n ||
    report.summary.duplicateSettlementCount > 0
  ) {
    process.exitCode = 1;
  }
}

await main();
