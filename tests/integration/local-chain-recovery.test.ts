import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ReconciliationRequiredError,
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
} from '@stp/treasury';

// Deterministic Anvil/Hardhat local-only test keys (never used with real funds).
const DEPLOYER_TEST_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const TREASURY_SIGNER_TEST_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;

interface FixtureData {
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
    amountDisplay: string;
    expectedAmountBaseUnits: string;
    recipientKey: 'recipientA' | 'recipientB';
    faultMode?: 'timeout_after_accept' | 'timeout_before_accept';
    expectedFinalStatus: string;
    expectedTransfersCount: number;
  }>;
}

const FIXTURE: FixtureData = JSON.parse(
  readFileSync(resolve(process.cwd(), 'tests/fixtures/phase1-scenarios.v1.json'), 'utf8'),
);

describe('Local EVM chain orchestration, duplicate submission, and broadcast-timeout recovery', () => {
  const openDbs: PgliteDatabaseClient[] = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      await openDbs.pop()!.close();
    }
  });

  async function setupHarness() {
    const db = await PgliteDatabaseClient.create();
    openDbs.push(db);
    await runMigrations(db);

    const chain = await LocalEvmChain.start({
      chainId: FIXTURE.chainId,
      autoMine: true,
      fundedAccounts: [
        { address: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', balanceWei: 100n * 10n ** 18n },
        { address: FIXTURE.actors.treasuryAddress, balanceWei: 100n * 10n ** 18n },
      ],
    });

    const initialSupply = BigInt(FIXTURE.initialTreasurySupplyBaseUnits);
    const { tokenAddress } = await chain.deployMockUsdc({
      deployerPrivateKey: DEPLOYER_TEST_KEY,
      initialHolder: FIXTURE.actors.treasuryAddress,
      initialSupply,
    });

    const edrRpc = new EdrEvmRpcAdapter(chain);
    const rpc = new FaultInjectableRpcAdapter(edrRpc);
    const signer = new LocalTestExternalSigner({
      [FIXTURE.actors.signerKeyId]: TREASURY_SIGNER_TEST_KEY,
    });

    const paymentService = new PaymentIntentService(db);
    const ledgerService = new LedgerService(db);
    const nonceCoordinator = new NonceCoordinator();

    const wallet = await paymentService.registerWallet({
      id: 'wal_treasury_main',
      tenantId: FIXTURE.actors.tenantId,
      label: 'Treasury Operating Wallet',
      address: FIXTURE.actors.treasuryAddress,
      signerKeyId: FIXTURE.actors.signerKeyId,
    });

    await paymentService.registerSupportedAsset({
      tenantId: FIXTURE.actors.tenantId,
      chainId: FIXTURE.chainId,
      tokenAddress,
      symbol: FIXTURE.token.symbol,
      name: FIXTURE.token.name,
      decimals: FIXTURE.token.decimals,
      finalityConfirmations: FIXTURE.token.finalityConfirmations,
    });

    const accounts = await ledgerService.ensureStandardWalletAccounts({
      tenantId: FIXTURE.actors.tenantId,
      walletId: wallet.id,
      chainId: FIXTURE.chainId,
      tokenAddress,
    });

    await ledgerService.postJournalEntry({
      tenantId: FIXTURE.actors.tenantId,
      chainId: FIXTURE.chainId,
      tokenAddress,
      postingTier: 'finalized',
      referenceType: 'genesis_funding',
      referenceId: 'init_01',
      description: 'Opening MockUSDC treasury balance',
      idempotencyKey: 'opening-balance-init-01',
      lines: [
        {
          accountId: accounts.walletAssetAccount.id,
          chainId: FIXTURE.chainId,
          tokenAddress,
          side: 'debit',
          amount: initialSupply,
        },
        {
          accountId: accounts.capitalAccount.id,
          chainId: FIXTURE.chainId,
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

    return {
      db,
      chain,
      rpc,
      signer,
      paymentService,
      ledgerService,
      nonceCoordinator,
      broadcaster,
      recovery,
      wallet,
      tokenAddress,
      initialSupply,
    };
  }

  async function createAndApprove(
    paymentService: PaymentIntentService,
    walletId: string,
    tokenAddress: EvmAddress,
    recipient: string,
    amount: bigint,
    idempotencyKey: string,
    feeOverrides?: { maxFeePerGasWei?: bigint; maxPriorityFeePerGasWei?: bigint },
  ) {
    const { intent: draft } = await paymentService.createPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      walletId,
      chainId: FIXTURE.chainId,
      tokenAddress,
      recipient,
      amount,
      feePolicy: {
        maxFeePerGasWei: feeOverrides?.maxFeePerGasWei ?? BigInt(FIXTURE.defaultFeePolicy.maxFeePerGasWei),
        maxPriorityFeePerGasWei:
          feeOverrides?.maxPriorityFeePerGasWei ?? BigInt(FIXTURE.defaultFeePolicy.maxPriorityFeePerGasWei),
        gasLimit: BigInt(FIXTURE.defaultFeePolicy.gasLimit),
      },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      createdBy: FIXTURE.actors.operatorId,
      idempotencyKey,
    });

    const pending = await paymentService.submitForApproval(
      FIXTURE.actors.tenantId,
      draft.id,
      draft.version,
    );
    const { intent: approved } = await paymentService.approvePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: pending.id,
      approverId: FIXTURE.actors.approverId,
      expectedPayloadDigest: pending.payloadDigest,
      expectedVersion: pending.version,
    });
    return approved;
  }

  it('scn_01: progresses approved -> signed -> submitted -> included (provisional) -> finalized with balanced ledger', async () => {
    const h = await setupHarness();
    const scn = FIXTURE.scenarios.find((s) => s.id === 'scn_01_happy_path_finality')!;
    const amount = parseDisplayAmountToBaseUnits(scn.amountDisplay, FIXTURE.token.decimals);
    expect(amount.toString()).toBe(scn.expectedAmountBaseUnits);

    const recipient = FIXTURE.actors[scn.recipientKey] as EvmAddress;
    await h.chain.setAutoMine(false);

    const approved = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      amount,
      scn.id,
    );

    const submitRes = await h.broadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(submitRes.disposition).toBe('submitted');
    expect(submitRes.intent.status).toBe('submitted');
    expect(submitRes.broadcastAttempt?.status).toBe('broadcasted');

    // Mine 1 block -> 1 confirmation (< 3 finalityConfirmations)
    await h.chain.mineBlocks(1);
    const includedRes = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(includedRes.outcome).toBe('reconciled_included_provisional');
    expect(includedRes.intent.status).toBe('included');
    expect(includedRes.confirmations).toBe(1);

    // Distinct provisional vs finalized ledger balances
    const midLedger = await h.ledgerService.getWalletAssetBalances({
      tenantId: FIXTURE.actors.tenantId,
      walletId: h.wallet.id,
      chainId: FIXTURE.chainId,
      tokenAddress: h.tokenAddress,
    });
    expect(midLedger.finalizedBalance).toBe(h.initialSupply);
    expect(midLedger.provisionalBalance).toBe(h.initialSupply - amount);

    // Mine 2 more blocks -> 3 confirmations (>= 3 finalityConfirmations)
    await h.chain.mineBlocks(2);
    const finalizedRes = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(finalizedRes.outcome).toBe('reconciled_finalized');
    expect(finalizedRes.intent.status).toBe('finalized');
    expect(finalizedRes.confirmations).toBe(3);

    const finalLedger = await h.ledgerService.getWalletAssetBalances({
      tenantId: FIXTURE.actors.tenantId,
      walletId: h.wallet.id,
      chainId: FIXTURE.chainId,
      tokenAddress: h.tokenAddress,
    });
    expect(finalLedger.finalizedBalance).toBe(h.initialSupply - amount);
    expect(finalLedger.provisionalDelta).toBe(0n);
    expect(finalLedger.provisionalBalance).toBe(h.initialSupply - amount);

    // On-chain balances match ledger exactly
    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipient)).toBe(amount);
    expect(await h.rpc.readErc20Balance(h.tokenAddress, h.wallet.address)).toBe(h.initialSupply - amount);

    const audit = await h.ledgerService.verifyAllEntriesBalanced(FIXTURE.actors.tenantId);
    expect(audit.unbalancedEntryIds).toEqual([]);
  });

  it('scn_02: concurrent duplicate submissions produce one signing request, one nonce, and one transfer', async () => {
    const h = await setupHarness();
    const scn = FIXTURE.scenarios.find((s) => s.id === 'scn_02_duplicate_submit_concurrency')!;
    const amount = BigInt(scn.expectedAmountBaseUnits);
    const recipient = FIXTURE.actors[scn.recipientKey] as EvmAddress;

    const approved = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      amount,
      scn.id,
    );

    const nonceBefore = await h.rpc.getTransactionCount(h.wallet.address, 'latest');

    const results = await Promise.all([
      h.broadcaster.submitPaymentIntent({ tenantId: FIXTURE.actors.tenantId, paymentIntentId: approved.id }),
      h.broadcaster.submitPaymentIntent({ tenantId: FIXTURE.actors.tenantId, paymentIntentId: approved.id }),
      h.broadcaster.submitPaymentIntent({ tenantId: FIXTURE.actors.tenantId, paymentIntentId: approved.id }),
    ]);

    const submittedResults = results.filter((r) => r.disposition === 'submitted');
    const blockedOrReplayed = results.filter(
      (r) => r.disposition === 'already_in_flight' || r.disposition === 'already_submitted',
    );
    expect(submittedResults).toHaveLength(1);
    expect(blockedOrReplayed).toHaveLength(2);

    // Subsequent duplicate submit replay after submission also returns already_submitted without resending
    const lateReplay = await h.broadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(lateReplay.disposition).toBe('already_submitted');
    expect(lateReplay.replayed).toBe(true);

    expect(h.signer.getSignInvocationCount(FIXTURE.actors.signerKeyId)).toBe(1);
    expect(h.rpc.sendRawTxAttempts).toBe(1);

    const signingRequests = await h.broadcaster.listSigningRequests(FIXTURE.actors.tenantId, approved.id);
    const attempts = await h.broadcaster.listBroadcastAttempts(FIXTURE.actors.tenantId, approved.id);
    const leases = await h.nonceCoordinator.listLeasesForIntent(
      h.db,
      FIXTURE.actors.tenantId,
      approved.id,
    );
    expect(signingRequests).toHaveLength(1);
    expect(attempts).toHaveLength(1);
    expect(leases).toHaveLength(1);

    await h.chain.mineBlocks(FIXTURE.token.finalityConfirmations);
    const rec = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(rec.intent.status).toBe('finalized');

    // Exactly 1 transfer executed on-chain & nonce advanced by exactly 1
    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipient)).toBe(amount);
    expect(await h.rpc.getTransactionCount(h.wallet.address, 'latest')).toBe(nonceBefore + 1n);
  });

  it('scn_03: broadcast timeout AFTER RPC accepted tx reconciles via persisted tx_hash with zero duplicate transfer', async () => {
    const h = await setupHarness();
    const scn = FIXTURE.scenarios.find((s) => s.id === 'scn_03_timeout_after_rpc_accept')!;
    const amount = BigInt(scn.expectedAmountBaseUnits);
    const recipient = FIXTURE.actors[scn.recipientKey] as EvmAddress;

    const approved = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      amount,
      scn.id,
    );

    const recipientBefore = await h.rpc.readErc20Balance(h.tokenAddress, recipient);
    const nonceBefore = await h.rpc.getTransactionCount(h.wallet.address, 'latest');

    // Inject gateway timeout right after the EVM node accepts the raw tx
    h.rpc.enqueueSendFault('timeout_after_accept');

    const res = await h.broadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(res.disposition).toBe('broadcast_uncertain');
    expect(res.requiresReconciliation).toBe(true);
    expect(res.intent.status).toBe('unknown');
    expect(res.broadcastAttempt?.status).toBe('uncertain_timeout');

    // Blind re-submission MUST be blocked while status is 'unknown'
    await expect(
      h.broadcaster.submitPaymentIntent({
        tenantId: FIXTURE.actors.tenantId,
        paymentIntentId: approved.id,
      }),
    ).rejects.toThrow(ReconciliationRequiredError);

    // Mine enough blocks for finality and run recovery
    await h.chain.mineBlocks(FIXTURE.token.finalityConfirmations);
    const recovered = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(recovered.outcome).toBe('reconciled_finalized');
    expect(recovered.intent.status).toBe('finalized');

    // Proves exact 1x transfer, 1x signing, 1x RPC broadcast, and balanced ledger
    expect(h.signer.getSignInvocationCount(FIXTURE.actors.signerKeyId)).toBe(1);
    expect(h.rpc.sendRawTxAttempts).toBe(1);
    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipient)).toBe(recipientBefore + amount);
    expect(await h.rpc.getTransactionCount(h.wallet.address, 'latest')).toBe(nonceBefore + 1n);

    const ledgerBalance = await h.ledgerService.getWalletAssetBalances({
      tenantId: FIXTURE.actors.tenantId,
      walletId: h.wallet.id,
      chainId: FIXTURE.chainId,
      tokenAddress: h.tokenAddress,
    });
    expect(ledgerBalance.finalizedBalance).toBe(h.initialSupply - amount);
    expect((await h.ledgerService.verifyAllEntriesBalanced(FIXTURE.actors.tenantId)).unbalancedEntryIds).toEqual([]);
  });

  it('scn_04: broadcast timeout BEFORE RPC accepted tx verifies missing tx and safely rebroadcasts exact signed tx', async () => {
    const h = await setupHarness();
    const scn = FIXTURE.scenarios.find((s) => s.id === 'scn_04_timeout_before_rpc_accept')!;
    const amount = BigInt(scn.expectedAmountBaseUnits);
    const recipient = FIXTURE.actors[scn.recipientKey] as EvmAddress;

    const approved = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      amount,
      scn.id,
    );

    const recipientBefore = await h.rpc.readErc20Balance(h.tokenAddress, recipient);
    h.rpc.enqueueSendFault('timeout_before_accept');

    const timedOut = await h.broadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(timedOut.disposition).toBe('broadcast_uncertain');
    expect(timedOut.intent.status).toBe('unknown');
    const persistedTxHash = timedOut.broadcastAttempt!.txHash;

    // Confirm tx is truly absent on-chain before recovery
    expect(await h.rpc.getTransactionByHash(persistedTxHash)).toBeNull();

    // Recovery verifies absent on-chain/mempool + safe nonce -> rebroadcasts exact signedRawTx without re-signing!
    const recovered1 = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(recovered1.outcome).toBe('reconciled_included_provisional');
    expect(recovered1.winningAttempt?.txHash).toBe(persistedTxHash);

    await h.chain.mineBlocks(FIXTURE.token.finalityConfirmations);
    const recovered2 = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(recovered2.outcome).toBe('reconciled_finalized');
    expect(recovered2.intent.status).toBe('finalized');

    // External signer was ONLY invoked once; exact same signed tx was rebroadcasted
    expect(h.signer.getSignInvocationCount(FIXTURE.actors.signerKeyId)).toBe(1);
    expect(await h.broadcaster.listSigningRequests(FIXTURE.actors.tenantId, approved.id)).toHaveLength(1);
    expect(await h.broadcaster.listBroadcastAttempts(FIXTURE.actors.tenantId, approved.id)).toHaveLength(1);
    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipient)).toBe(recipientBefore + amount);
  });

  it('scn_05: fee-bumped replacement reuses the single leased nonce and stays linked to one intent', async () => {
    const h = await setupHarness();
    const scn = FIXTURE.scenarios.find((s) => s.id === 'scn_05_same_nonce_replacement')!;
    const amount = BigInt(scn.expectedAmountBaseUnits);
    const recipient = FIXTURE.actors[scn.recipientKey] as EvmAddress;

    await h.chain.setAutoMine(false);

    const approved = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      amount,
      scn.id,
      { maxFeePerGasWei: 2_000_000_000n, maxPriorityFeePerGasWei: 1_000_000_000n },
    );

    const first = await h.broadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(first.intent.status).toBe('submitted');
    const originalNonce = first.broadcastAttempt!.nonce;

    const replaced = await h.broadcaster.replacePaymentTransaction({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
      newMaxFeePerGasWei: 6_000_000_000n,
      newMaxPriorityFeePerGasWei: 2_000_000_000n,
    });
    expect(replaced.disposition).toBe('submitted');
    expect(replaced.broadcastAttempt!.nonce).toBe(originalNonce);
    expect(replaced.broadcastAttempt!.txHash).not.toBe(first.broadcastAttempt!.txHash);

    await h.chain.mineBlocks(FIXTURE.token.finalityConfirmations);
    const finalRes = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approved.id,
    });
    expect(finalRes.outcome).toBe('reconciled_finalized');
    expect(finalRes.winningAttempt?.txHash).toBe(replaced.broadcastAttempt!.txHash);

    const leases = await h.nonceCoordinator.listLeasesForIntent(h.db, FIXTURE.actors.tenantId, approved.id);
    expect(leases).toHaveLength(1);
    expect(leases[0]!.nonce).toBe(originalNonce);
    expect(leases[0]!.status).toBe('confirmed');
    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipient)).toBe(amount);
  });

  it('scn_06: handles reverted on-chain transfer, crash between sign & broadcast, and provisional reorg compensation', async () => {
    const h = await setupHarness();
    const scn = FIXTURE.scenarios.find((s) => s.id === 'scn_06_insufficient_balance_revert')!;
    const tooLargeAmount = BigInt(scn.expectedAmountBaseUnits);
    const recipient = FIXTURE.actors[scn.recipientKey] as EvmAddress;

    // 1. Reverted transfer on-chain (5,000 MUSDC > 1,000 MUSDC supply)
    const approvedRevert = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      tooLargeAmount,
      scn.id,
    );
    await h.broadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approvedRevert.id,
    });
    const revertRec = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approvedRevert.id,
    });
    expect(revertRec.outcome).toBe('reconciled_reverted_failed');
    expect(revertRec.intent.status).toBe('failed');
    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipient)).toBe(0n);

    // 2. Worker crash simulation right after persisting signed tx and before RPC broadcast
    let simulatedCrash = true;
    const crashProneBroadcaster = new PaymentBroadcaster({
      db: h.db,
      paymentService: h.paymentService,
      nonceCoordinator: h.nonceCoordinator,
      signer: h.signer,
      rpc: h.rpc,
      beforeBroadcastHook: async () => {
        if (simulatedCrash) {
          throw new Error('SIMULATED_PROCESS_CRASH_AFTER_PERSIST_BEFORE_BROADCAST');
        }
      },
    });

    const crashAmount = 15_000_000n;
    const approvedCrash = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      crashAmount,
      'scn_crash_resume',
    );
    await expect(
      crashProneBroadcaster.submitPaymentIntent({
        tenantId: FIXTURE.actors.tenantId,
        paymentIntentId: approvedCrash.id,
      }),
    ).rejects.toThrow('SIMULATED_PROCESS_CRASH_AFTER_PERSIST_BEFORE_BROADCAST');

    const persistedBeforeCrash = await h.paymentService.getPaymentIntent(
      FIXTURE.actors.tenantId,
      approvedCrash.id,
    );
    expect(persistedBeforeCrash.status).toBe('signed');

    // Recover worker without re-signing or burning a second nonce
    simulatedCrash = false;
    const signCountBeforeResume = h.signer.getSignInvocationCount(FIXTURE.actors.signerKeyId);
    const resumed = await crashProneBroadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approvedCrash.id,
    });
    expect(resumed.disposition).toBe('submitted');
    expect(h.signer.getSignInvocationCount(FIXTURE.actors.signerKeyId)).toBe(signCountBeforeResume);

    await h.chain.mineBlocks(FIXTURE.token.finalityConfirmations);
    const finalizedCrash = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approvedCrash.id,
    });
    expect(finalizedCrash.intent.status).toBe('finalized');

    // 3. Reorg simulation: provisional inclusion -> chain snapshot revert -> compensating ledger reversal
    const reorgSnap = await h.chain.snapshot();
    await h.chain.setAutoMine(false);
    const reorgAmount = 5_000_000n;
    const approvedReorg = await createAndApprove(
      h.paymentService,
      h.wallet.id,
      h.tokenAddress,
      recipient,
      reorgAmount,
      'scn_reorg_provisional',
    );
    await h.broadcaster.submitPaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approvedReorg.id,
    });
    await h.chain.mineBlocks(1);

    const provIncluded = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approvedReorg.id,
    });
    expect(provIncluded.outcome).toBe('reconciled_included_provisional');

    const balanceDuringReorg = await h.ledgerService.getWalletAssetBalances({
      tenantId: FIXTURE.actors.tenantId,
      walletId: h.wallet.id,
      chainId: FIXTURE.chainId,
      tokenAddress: h.tokenAddress,
    });
    expect(balanceDuringReorg.provisionalBalance).toBe(h.initialSupply - crashAmount - reorgAmount);

    // Simulate chain reorg wiping the provisionally included block
    await h.chain.revert(reorgSnap);
    const reorged = await h.recovery.reconcilePaymentIntent({
      tenantId: FIXTURE.actors.tenantId,
      paymentIntentId: approvedReorg.id,
    });
    expect(reorged.outcome).toBe('reorg_detected_compensated');
    expect(reorged.intent.status).toBe('reorged');

    const balanceAfterReorg = await h.ledgerService.getWalletAssetBalances({
      tenantId: FIXTURE.actors.tenantId,
      walletId: h.wallet.id,
      chainId: FIXTURE.chainId,
      tokenAddress: h.tokenAddress,
    });
    expect(balanceAfterReorg.finalizedBalance).toBe(h.initialSupply - crashAmount);
    expect(balanceAfterReorg.provisionalDelta).toBe(0n);
    expect(balanceAfterReorg.provisionalBalance).toBe(h.initialSupply - crashAmount);
    expect((await h.ledgerService.verifyAllEntriesBalanced(FIXTURE.actors.tenantId)).unbalancedEntryIds).toEqual([]);
  });

  it('scn_07: coordinates distinct sequential nonces for concurrent intents sharing one signer', async () => {
    const h = await setupHarness();
    const recipientA = FIXTURE.actors.recipientA as EvmAddress;
    const recipientB = FIXTURE.actors.recipientB as EvmAddress;

    const [intentA, intentB] = await Promise.all([
      createAndApprove(
        h.paymentService,
        h.wallet.id,
        h.tokenAddress,
        recipientA,
        11_000_000n,
        'scn_07_a',
      ),
      createAndApprove(
        h.paymentService,
        h.wallet.id,
        h.tokenAddress,
        recipientB,
        22_000_000n,
        'scn_07_b',
      ),
    ]);

    await h.chain.setAutoMine(false);
    const [subA, subB] = await Promise.all([
      h.broadcaster.submitPaymentIntent({ tenantId: FIXTURE.actors.tenantId, paymentIntentId: intentA.id }),
      h.broadcaster.submitPaymentIntent({ tenantId: FIXTURE.actors.tenantId, paymentIntentId: intentB.id }),
    ]);
    await h.chain.mineBlocks(1);
    await h.chain.setAutoMine(true);

    expect(subA.disposition).toBe('submitted');
    expect(subB.disposition).toBe('submitted');
    const nonces = [subA.broadcastAttempt!.nonce, subB.broadcastAttempt!.nonce].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    expect(nonces).toEqual([0n, 1n]);

    await h.chain.mineBlocks(FIXTURE.token.finalityConfirmations);
    const [recA, recB] = await Promise.all([
      h.recovery.reconcilePaymentIntent({ tenantId: FIXTURE.actors.tenantId, paymentIntentId: intentA.id }),
      h.recovery.reconcilePaymentIntent({ tenantId: FIXTURE.actors.tenantId, paymentIntentId: intentB.id }),
    ]);
    expect(recA.intent.status).toBe('finalized');
    expect(recB.intent.status).toBe('finalized');

    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipientA)).toBe(11_000_000n);
    expect(await h.rpc.readErc20Balance(h.tokenAddress, recipientB)).toBe(22_000_000n);
    expect((await h.ledgerService.verifyAllEntriesBalanced(FIXTURE.actors.tenantId)).unbalancedEntryIds).toEqual([]);
  });
});
