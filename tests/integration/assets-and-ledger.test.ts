import { afterEach, describe, expect, it } from 'vitest';
import {
  AssetMismatchError,
  AssetPrecisionError,
  MAX_UINT256,
  UnbalancedJournalError,
  addAssetAmounts,
  createAssetAmount,
  formatBaseUnits,
  parseBaseUnits,
  parseDisplayAmountToBaseUnits,
  parsePositiveBaseUnits,
  subtractAssetAmounts,
} from '@stp/contracts';
import { LedgerService, PgliteDatabaseClient, runMigrations } from '@stp/treasury';

const TOKEN_A = '0x1111111111111111111111111111111111111111';
const TOKEN_B = '0x2222222222222222222222222222222222222222';

describe('Asset-safe integer amounts & balanced double-entry ledger', () => {
  const openDbs: PgliteDatabaseClient[] = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      await openDbs.pop()!.close();
    }
  });

  async function setupDb(): Promise<{ db: PgliteDatabaseClient; ledger: LedgerService }> {
    const db = await PgliteDatabaseClient.create();
    openDbs.push(db);
    await runMigrations(db);
    await db.query(
      `INSERT INTO wallets (id, tenant_id, label, address, signer_key_id)
       VALUES ('wal_1', 'tenant_1', 'Test Treasury Wallet', '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'key_test_1')`,
    );
    return { db, ledger: new LedgerService(db) };
  }

  it('enforces strict integer base units and exact string decimal conversions', () => {
    expect(parseBaseUnits(0n)).toBe(0n);
    expect(parseBaseUnits('125500000')).toBe(125_500_000n);
    expect(parseBaseUnits(MAX_UINT256)).toBe(MAX_UINT256);
    expect(parsePositiveBaseUnits('1')).toBe(1n);

    expect(parseDisplayAmountToBaseUnits('125.50', 6)).toBe(125_500_000n);
    expect(parseDisplayAmountToBaseUnits('0.000001', 6)).toBe(1n);
    expect(formatBaseUnits(125_500_000n, 6)).toBe('125.500000');
    expect(formatBaseUnits(1n, 6)).toBe('0.000001');

    // Rejects floats, scientific notation, whitespace, negative, > uint256, and truncation
    expect(() => parseBaseUnits(1.5)).toThrow(AssetPrecisionError);
    expect(() => parseBaseUnits('1.5')).toThrow(AssetPrecisionError);
    expect(() => parseBaseUnits('1e6')).toThrow(AssetPrecisionError);
    expect(() => parseBaseUnits(' 100')).toThrow(AssetPrecisionError);
    expect(() => parseBaseUnits(-1n)).toThrow(AssetPrecisionError);
    expect(() => parseBaseUnits(MAX_UINT256 + 1n)).toThrow(AssetPrecisionError);
    expect(() => parsePositiveBaseUnits(0n)).toThrow(AssetPrecisionError);
    expect(() => parseDisplayAmountToBaseUnits('1.1234567', 6)).toThrow(AssetPrecisionError);
  });

  it('prevents mixing assets even if symbols match; identity is (chainId, tokenAddress)', () => {
    const tokenAChain31337 = createAssetAmount(31337, TOKEN_A, 1_000_000n);
    const tokenBChain31337 = createAssetAmount(31337, TOKEN_B, 500_000n);
    const tokenAChain84532 = createAssetAmount(84532, TOKEN_A, 1_000_000n);
    const sameAsset = createAssetAmount(31337, '0x1111111111111111111111111111111111111111'.replace(/11$/, '11'), 250_000n);
    const mixedCaseSameAsset = createAssetAmount(31337, '0xAaBbCcDdEeFf0011223344556677889900aAbBcC', 100n);
    expect(mixedCaseSameAsset.tokenAddress).toBe('0xaabbccddeeff0011223344556677889900aabbcc');

    expect(addAssetAmounts(tokenAChain31337, sameAsset).amount).toBe(1_250_000n);
    expect(subtractAssetAmounts(tokenAChain31337, sameAsset).amount).toBe(750_000n);

    expect(() => addAssetAmounts(tokenAChain31337, tokenBChain31337)).toThrow(AssetMismatchError);
    expect(() => addAssetAmounts(tokenAChain31337, tokenAChain84532)).toThrow(AssetMismatchError);
    expect(() => subtractAssetAmounts(tokenAChain31337, tokenBChain31337)).toThrow(AssetMismatchError);
  });

  it('posts balanced uint256-safe journals and keeps provisional vs finalized balances distinct', async () => {
    const { ledger } = await setupDb();
    const tenantId = 'tenant_1';
    const walletId = 'wal_1';

    const accounts = await ledger.ensureStandardWalletAccounts({
      tenantId,
      walletId,
      chainId: 31337,
      tokenAddress: TOKEN_A,
    });

    // Large uint256-safe amount well above Number.MAX_SAFE_INTEGER (2^53 - 1)
    const largeAmount = 90_071_992_547_409_930_000n;
    const holdAmount = 1_500_000_000_000_000_000n;

    await ledger.postJournalEntry({
      tenantId,
      chainId: 31337,
      tokenAddress: TOKEN_A,
      postingTier: 'finalized',
      referenceType: 'funding',
      referenceId: 'fund_1',
      description: 'Initial treasury funding',
      idempotencyKey: 'fund-1',
      lines: [
        { accountId: accounts.walletAssetAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'debit', amount: largeAmount },
        { accountId: accounts.capitalAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'credit', amount: largeAmount },
      ],
    });

    const provisionalRes = await ledger.postJournalEntry({
      tenantId,
      chainId: 31337,
      tokenAddress: TOKEN_A,
      postingTier: 'provisional',
      referenceType: 'payment_intent',
      referenceId: 'pi_1',
      description: 'Provisional outbound transfer',
      idempotencyKey: 'prov-pi-1',
      lines: [
        { accountId: accounts.provisionalClearingAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'debit', amount: holdAmount },
        { accountId: accounts.walletAssetAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'credit', amount: holdAmount },
      ],
    });

    // Provisional balance decreased while finalized balance remains untouched
    const midSnap = await ledger.getAccountBalance(tenantId, accounts.walletAssetAccount.id);
    expect(midSnap.finalizedBalance).toBe(largeAmount);
    expect(midSnap.provisionalDelta).toBe(-holdAmount);
    expect(midSnap.provisionalBalance).toBe(largeAmount - holdAmount);

    // Compensating reversal restores provisional balance without destructive edits
    await ledger.reverseJournalEntry({
      tenantId,
      entryId: provisionalRes.entry.id,
      idempotencyKey: 'rev-prov-pi-1',
      referenceType: 'payment_intent',
      referenceId: 'pi_1',
      description: 'Reverse provisional hold on reorg',
    });

    const afterReversal = await ledger.getAccountBalance(tenantId, accounts.walletAssetAccount.id);
    expect(afterReversal.finalizedBalance).toBe(largeAmount);
    expect(afterReversal.provisionalDelta).toBe(0n);
    expect(afterReversal.provisionalBalance).toBe(largeAmount);

    const audit = await ledger.verifyAllEntriesBalanced(tenantId);
    expect(audit.totalEntries).toBe(3);
    expect(audit.unbalancedEntryIds).toEqual([]);
  });

  it('rejects unbalanced journals, cross-asset lines, and destructive edits at BOTH service and PostgreSQL layers', async () => {
    const { db, ledger } = await setupDb();
    const tenantId = 'tenant_1';

    const acctsA = await ledger.ensureStandardWalletAccounts({
      tenantId,
      walletId: 'wal_1',
      chainId: 31337,
      tokenAddress: TOKEN_A,
    });
    const acctsB = await ledger.ensureStandardWalletAccounts({
      tenantId,
      walletId: 'wal_1',
      chainId: 31337,
      tokenAddress: TOKEN_B,
    });

    // 1. Service-level rejection of unbalanced lines
    await expect(
      ledger.postJournalEntry({
        tenantId,
        chainId: 31337,
        tokenAddress: TOKEN_A,
        postingTier: 'finalized',
        referenceType: 'test',
        referenceId: 't1',
        description: 'Unbalanced entry',
        idempotencyKey: 'unbal-1',
        lines: [
          { accountId: acctsA.walletAssetAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'debit', amount: 100n },
          { accountId: acctsA.capitalAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'credit', amount: 99n },
        ],
      }),
    ).rejects.toThrow(UnbalancedJournalError);

    // 2. Service-level rejection of mixing distinct assets in one entry
    await expect(
      ledger.postJournalEntry({
        tenantId,
        chainId: 31337,
        tokenAddress: TOKEN_A,
        postingTier: 'finalized',
        referenceType: 'test',
        referenceId: 't2',
        description: 'Mixed asset entry',
        idempotencyKey: 'mix-1',
        lines: [
          { accountId: acctsA.walletAssetAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'debit', amount: 100n },
          { accountId: acctsB.capitalAccount.id, chainId: 31337, tokenAddress: TOKEN_B, side: 'credit', amount: 100n },
        ],
      }),
    ).rejects.toThrow(AssetMismatchError);

    // 3. Raw PostgreSQL trigger rejects unbalanced commit even bypassing service code
    await expect(
      db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO journal_entries (id, tenant_id, chain_id, token_address, posting_tier, reference_type, reference_id, description, idempotency_key)
           VALUES ('je_raw_1', $1, 31337, $2, 'finalized', 'raw', 'r1', 'raw unbalanced', 'raw-1')`,
          [tenantId, TOKEN_A],
        );
        await tx.query(
          `INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, chain_id, token_address, side, amount)
           VALUES
             ('jl_raw_1', $1, 'je_raw_1', $2, 31337, $3, 'debit', 500),
             ('jl_raw_2', $1, 'je_raw_1', $4, 31337, $3, 'credit', 400)`,
          [tenantId, acctsA.walletAssetAccount.id, TOKEN_A, acctsA.capitalAccount.id],
        );
      }),
    ).rejects.toThrow(/Unbalanced journal entry/);

    // 4. Raw PostgreSQL trigger forbids UPDATE or DELETE on posted journal entries/lines
    const posted = await ledger.postJournalEntry({
      tenantId,
      chainId: 31337,
      tokenAddress: TOKEN_A,
      postingTier: 'finalized',
      referenceType: 'funding',
      referenceId: 'f_imm',
      description: 'Immutable journal test',
      idempotencyKey: 'imm-1',
      lines: [
        { accountId: acctsA.walletAssetAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'debit', amount: 1_000n },
        { accountId: acctsA.capitalAccount.id, chainId: 31337, tokenAddress: TOKEN_A, side: 'credit', amount: 1_000n },
      ],
    });

    await expect(
      db.query(`UPDATE journal_entries SET description = 'tampered' WHERE id = $1`, [posted.entry.id]),
    ).rejects.toThrow(/Ledger immutability violation/);

    await expect(
      db.query(`DELETE FROM journal_lines WHERE journal_entry_id = $1`, [posted.entry.id]),
    ).rejects.toThrow(/Ledger immutability violation/);
  });
});
