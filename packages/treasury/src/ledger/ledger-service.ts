import { randomUUID } from 'node:crypto';
import {
  CreateLedgerAccountInputSchema,
  IdempotencyConflictError,
  LedgerAccountNotFoundError,
  PostJournalEntryInputSchema,
  computeRequestDigest,
  makeAssetKey,
  normalizeEvmAddress,
  parseChainId,
  validateAndNormalizeJournalEntryInput,
  type AccountBalanceSnapshot,
  type CreateLedgerAccountInput,
  type JournalEntry,
  type JournalLine,
  type JournalSide,
  type LedgerAccount,
  type LedgerAccountType,
  type PostJournalEntryInput,
  type PostingTier,
} from '@stp/contracts';
import {
  rowBigInt,
  rowInt,
  rowIsoTimestamp,
  type DatabaseClient,
  type DatabaseTransaction,
  type QueryExecutor,
} from '../db/types.js';

interface AccountRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  code: string;
  account_type: LedgerAccountType;
  chain_id: unknown;
  token_address: string;
  wallet_id: string | null;
  created_at: unknown;
}

interface JournalEntryRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  chain_id: unknown;
  token_address: string;
  posting_tier: PostingTier;
  reference_type: string;
  reference_id: string;
  reverses_entry_id: string | null;
  description: string;
  idempotency_key: string;
  created_at: unknown;
}

interface JournalLineRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  journal_entry_id: string;
  account_id: string;
  chain_id: unknown;
  token_address: string;
  side: JournalSide;
  amount: unknown;
  created_at: unknown;
}

function mapAccount(row: AccountRow): LedgerAccount {
  const chainId = parseChainId(rowInt(row.chain_id, 'chain_id'));
  const tokenAddress = normalizeEvmAddress(row.token_address);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    accountType: row.account_type,
    chainId,
    tokenAddress,
    assetKey: makeAssetKey(chainId, tokenAddress),
    walletId: row.wallet_id,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
  };
}

function mapLine(row: JournalLineRow): JournalLine {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    journalEntryId: row.journal_entry_id,
    accountId: row.account_id,
    chainId: parseChainId(rowInt(row.chain_id, 'chain_id')),
    tokenAddress: normalizeEvmAddress(row.token_address),
    side: row.side,
    amount: rowBigInt(row.amount, 'amount'),
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
  };
}

function mapEntry(row: JournalEntryRow, lines: JournalLine[]): JournalEntry {
  const chainId = parseChainId(rowInt(row.chain_id, 'chain_id'));
  const tokenAddress = normalizeEvmAddress(row.token_address);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    chainId,
    tokenAddress,
    assetKey: makeAssetKey(chainId, tokenAddress),
    postingTier: row.posting_tier,
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    reversesEntryId: row.reverses_entry_id,
    description: row.description,
    idempotencyKey: row.idempotency_key,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
    lines,
  };
}

function isDebitNormal(accountType: LedgerAccountType): boolean {
  return accountType === 'asset' || accountType === 'expense' || accountType === 'clearing';
}

function canonicalLinesForDigest(
  lines: ReadonlyArray<{ accountId: string; side: string; amount: bigint }>,
) {
  return lines
    .map((l) => ({
      accountId: l.accountId,
      side: l.side,
      amount: l.amount.toString(),
    }))
    .sort((a, b) =>
      `${a.accountId}:${a.side}:${a.amount}`.localeCompare(`${b.accountId}:${b.side}:${b.amount}`),
    );
}

export class LedgerService {
  constructor(private readonly db: DatabaseClient) {}

  private async withTx<T>(tx: DatabaseTransaction | undefined, fn: (exec: DatabaseTransaction) => Promise<T>): Promise<T> {
    if (tx) {
      return fn(tx);
    }
    return this.db.transaction(fn);
  }

  public async getOrCreateAccount(
    rawInput: CreateLedgerAccountInput,
    tx?: DatabaseTransaction,
  ): Promise<LedgerAccount> {
    const parsed = CreateLedgerAccountInputSchema.parse(rawInput);
    return this.withTx(tx, async (exec) => {
      const existing = await exec.query<AccountRow>(
        `SELECT * FROM ledger_accounts
         WHERE tenant_id = $1 AND code = $2 AND chain_id = $3 AND token_address = $4`,
        [parsed.tenantId, parsed.code, parsed.chainId, parsed.tokenAddress],
      );
      if (existing.rows[0]) {
        return mapAccount(existing.rows[0]);
      }

      const id = parsed.id ?? `acct_${randomUUID()}`;
      const inserted = await exec.query<AccountRow>(
        `INSERT INTO ledger_accounts (id, tenant_id, code, account_type, chain_id, token_address, wallet_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, code, chain_id, token_address) DO NOTHING
         RETURNING *`,
        [
          id,
          parsed.tenantId,
          parsed.code,
          parsed.accountType,
          parsed.chainId,
          parsed.tokenAddress,
          parsed.walletId ?? null,
        ],
      );
      if (inserted.rows[0]) {
        return mapAccount(inserted.rows[0]);
      }

      const retry = await exec.query<AccountRow>(
        `SELECT * FROM ledger_accounts
         WHERE tenant_id = $1 AND code = $2 AND chain_id = $3 AND token_address = $4`,
        [parsed.tenantId, parsed.code, parsed.chainId, parsed.tokenAddress],
      );
      if (!retry.rows[0]) {
        throw new LedgerAccountNotFoundError(`Failed to fetch ledger account ${parsed.code}`);
      }
      return mapAccount(retry.rows[0]);
    });
  }

  public async ensureStandardWalletAccounts(
    params: {
      tenantId: string;
      walletId: string;
      chainId: number;
      tokenAddress: string;
    },
    tx?: DatabaseTransaction,
  ): Promise<{
    walletAssetAccount: LedgerAccount;
    provisionalClearingAccount: LedgerAccount;
    settledPaymentsAccount: LedgerAccount;
    capitalAccount: LedgerAccount;
  }> {
    const walletAssetAccount = await this.getOrCreateAccount(
      {
        tenantId: params.tenantId,
        code: `asset:wallet:${params.walletId}`,
        accountType: 'asset',
        chainId: params.chainId,
        tokenAddress: params.tokenAddress,
        walletId: params.walletId,
      },
      tx,
    );
    const provisionalClearingAccount = await this.getOrCreateAccount(
      {
        tenantId: params.tenantId,
        code: 'clearing:outbound_pending',
        accountType: 'clearing',
        chainId: params.chainId,
        tokenAddress: params.tokenAddress,
      },
      tx,
    );
    const settledPaymentsAccount = await this.getOrCreateAccount(
      {
        tenantId: params.tenantId,
        code: 'expense:settled_payments',
        accountType: 'expense',
        chainId: params.chainId,
        tokenAddress: params.tokenAddress,
      },
      tx,
    );
    const capitalAccount = await this.getOrCreateAccount(
      {
        tenantId: params.tenantId,
        code: 'equity:treasury_capital',
        accountType: 'equity',
        chainId: params.chainId,
        tokenAddress: params.tokenAddress,
      },
      tx,
    );

    return {
      walletAssetAccount,
      provisionalClearingAccount,
      settledPaymentsAccount,
      capitalAccount,
    };
  }

  public async postJournalEntry(
    rawInput: PostJournalEntryInput,
    tx?: DatabaseTransaction,
  ): Promise<{ entry: JournalEntry; created: boolean }> {
    const schemaParsed = PostJournalEntryInputSchema.parse(rawInput);
    const normalized = validateAndNormalizeJournalEntryInput(schemaParsed);
    const entryDigest = computeRequestDigest({
      tenantId: normalized.tenantId,
      chainId: normalized.chainId,
      tokenAddress: normalized.tokenAddress,
      postingTier: normalized.postingTier,
      referenceType: normalized.referenceType,
      referenceId: normalized.referenceId,
      reversesEntryId: normalized.reversesEntryId,
      lines: canonicalLinesForDigest(normalized.lines),
    });

    return this.withTx(tx, async (exec) => {
      const existingRes = await exec.query<JournalEntryRow>(
        `SELECT * FROM journal_entries
         WHERE tenant_id = $1 AND idempotency_key = $2`,
        [normalized.tenantId, normalized.idempotencyKey],
      );
      if (existingRes.rows[0]) {
        const existing = await this.hydrateEntry(exec, existingRes.rows[0]);
        const existingDigest = computeRequestDigest({
          tenantId: existing.tenantId,
          chainId: existing.chainId,
          tokenAddress: existing.tokenAddress,
          postingTier: existing.postingTier,
          referenceType: existing.referenceType,
          referenceId: existing.referenceId,
          reversesEntryId: existing.reversesEntryId,
          lines: canonicalLinesForDigest(existing.lines),
        });
        if (existingDigest !== entryDigest) {
          throw new IdempotencyConflictError(
            `Journal idempotencyKey '${normalized.idempotencyKey}' already used with a different journal payload`,
            { idempotencyKey: normalized.idempotencyKey, existingEntryId: existing.id },
          );
        }
        return { entry: existing, created: false };
      }

      const entryId = normalized.id ?? `je_${randomUUID()}`;
      const insertedEntry = await exec.query<JournalEntryRow>(
        `INSERT INTO journal_entries (
          id, tenant_id, chain_id, token_address, posting_tier,
          reference_type, reference_id, reverses_entry_id, description, idempotency_key
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *`,
        [
          entryId,
          normalized.tenantId,
          normalized.chainId,
          normalized.tokenAddress,
          normalized.postingTier,
          normalized.referenceType,
          normalized.referenceId,
          normalized.reversesEntryId,
          normalized.description,
          normalized.idempotencyKey,
        ],
      );
      const entryRow = insertedEntry.rows[0];
      if (!entryRow) {
        throw new Error('Failed to insert journal_entries row');
      }

      const lines: JournalLine[] = [];
      for (const line of normalized.lines) {
        const lineId = `jl_${randomUUID()}`;
        const insertedLine = await exec.query<JournalLineRow>(
          `INSERT INTO journal_lines (
            id, tenant_id, journal_entry_id, account_id, chain_id, token_address, side, amount
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          RETURNING *`,
          [
            lineId,
            normalized.tenantId,
            entryId,
            line.accountId,
            line.chainId,
            line.tokenAddress,
            line.side,
            line.amount.toString(),
          ],
        );
        if (!insertedLine.rows[0]) {
          throw new Error('Failed to insert journal_lines row');
        }
        lines.push(mapLine(insertedLine.rows[0]));
      }

      await exec.query(
        `INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, $2, 'journal_entry', $3, 'journal_entry.posted', $4::jsonb)`,
        [
          `evt_${randomUUID()}`,
          normalized.tenantId,
          entryId,
          JSON.stringify({
            journalEntryId: entryId,
            chainId: normalized.chainId,
            tokenAddress: normalized.tokenAddress,
            postingTier: normalized.postingTier,
            referenceType: normalized.referenceType,
            referenceId: normalized.referenceId,
            reversesEntryId: normalized.reversesEntryId,
          }),
        ],
      );

      return { entry: mapEntry(entryRow, lines), created: true };
    });
  }

  public async reverseJournalEntry(
    params: {
      tenantId: string;
      entryId: string;
      idempotencyKey: string;
      referenceType: string;
      referenceId: string;
      description: string;
    },
    tx?: DatabaseTransaction,
  ): Promise<{ entry: JournalEntry; created: boolean }> {
    return this.withTx(tx, async (exec) => {
      const origRes = await exec.query<JournalEntryRow>(
        `SELECT * FROM journal_entries WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.entryId],
      );
      const origRow = origRes.rows[0];
      if (!origRow) {
        throw new LedgerAccountNotFoundError(`Journal entry not found for reversal: ${params.entryId}`);
      }
      const orig = await this.hydrateEntry(exec, origRow);

      const alreadyReversed = await exec.query<JournalEntryRow>(
        `SELECT * FROM journal_entries WHERE tenant_id = $1 AND reverses_entry_id = $2`,
        [params.tenantId, orig.id],
      );
      if (alreadyReversed.rows[0]) {
        return {
          entry: await this.hydrateEntry(exec, alreadyReversed.rows[0]),
          created: false,
        };
      }

      return this.postJournalEntry(
        {
          tenantId: params.tenantId,
          chainId: orig.chainId,
          tokenAddress: orig.tokenAddress,
          postingTier: orig.postingTier,
          referenceType: params.referenceType,
          referenceId: params.referenceId,
          reversesEntryId: orig.id,
          description: params.description,
          idempotencyKey: params.idempotencyKey,
          lines: orig.lines.map((line) => ({
            accountId: line.accountId,
            chainId: line.chainId,
            tokenAddress: line.tokenAddress,
            side: line.side === 'debit' ? 'credit' : 'debit',
            amount: line.amount,
          })),
        },
        exec,
      );
    });
  }

  public async getJournalEntryByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
    exec: QueryExecutor = this.db,
  ): Promise<JournalEntry | null> {
    const res = await exec.query<JournalEntryRow>(
      `SELECT * FROM journal_entries WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenantId, idempotencyKey],
    );
    if (!res.rows[0]) {
      return null;
    }
    return this.hydrateEntry(exec, res.rows[0]);
  }

  public async listJournalEntriesForReference(
    tenantId: string,
    referenceType: string,
    referenceId: string,
    exec: QueryExecutor = this.db,
  ): Promise<JournalEntry[]> {
    const res = await exec.query<JournalEntryRow>(
      `SELECT * FROM journal_entries
       WHERE tenant_id = $1 AND reference_type = $2 AND reference_id = $3
       ORDER BY created_at ASC`,
      [tenantId, referenceType, referenceId],
    );
    const out: JournalEntry[] = [];
    for (const row of res.rows) {
      out.push(await this.hydrateEntry(exec, row));
    }
    return out;
  }

  public async getAccountBalance(
    tenantId: string,
    accountId: string,
    exec: QueryExecutor = this.db,
  ): Promise<AccountBalanceSnapshot> {
    const acctRes = await exec.query<AccountRow>(
      `SELECT * FROM ledger_accounts WHERE tenant_id = $1 AND id = $2`,
      [tenantId, accountId],
    );
    const acctRow = acctRes.rows[0];
    if (!acctRow) {
      throw new LedgerAccountNotFoundError(`Ledger account not found: ${accountId}`);
    }
    const account = mapAccount(acctRow);

    const aggRes = await exec.query<{
      posting_tier: PostingTier;
      debit_sum: unknown;
      credit_sum: unknown;
    }>(
      `SELECT
         je.posting_tier,
         COALESCE(SUM(CASE WHEN jl.side = 'debit' THEN jl.amount ELSE 0 END), 0) AS debit_sum,
         COALESCE(SUM(CASE WHEN jl.side = 'credit' THEN jl.amount ELSE 0 END), 0) AS credit_sum
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE jl.tenant_id = $1 AND jl.account_id = $2
       GROUP BY je.posting_tier`,
      [tenantId, accountId],
    );

    let finalizedBalance = 0n;
    let provisionalDelta = 0n;
    const debitNormal = isDebitNormal(account.accountType);

    for (const row of aggRes.rows) {
      const debits = rowBigInt(row.debit_sum, 'debit_sum');
      const credits = rowBigInt(row.credit_sum, 'credit_sum');
      const net = debitNormal ? debits - credits : credits - debits;
      if (row.posting_tier === 'finalized') {
        finalizedBalance += net;
      } else {
        provisionalDelta += net;
      }
    }

    return {
      accountId: account.id,
      tenantId: account.tenantId,
      code: account.code,
      accountType: account.accountType,
      chainId: account.chainId,
      tokenAddress: account.tokenAddress,
      assetKey: account.assetKey,
      finalizedBalance,
      provisionalDelta,
      provisionalBalance: finalizedBalance + provisionalDelta,
    };
  }

  public async getWalletAssetBalances(params: {
    tenantId: string;
    walletId: string;
    chainId: number;
    tokenAddress: string;
  }): Promise<AccountBalanceSnapshot> {
    const acct = await this.getOrCreateAccount({
      tenantId: params.tenantId,
      code: `asset:wallet:${params.walletId}`,
      accountType: 'asset',
      chainId: params.chainId,
      tokenAddress: params.tokenAddress,
      walletId: params.walletId,
    });
    return this.getAccountBalance(params.tenantId, acct.id);
  }

  public async listBalances(params: {
    tenantId: string;
    walletId?: string;
    chainId?: number;
    tokenAddress?: string;
  }): Promise<AccountBalanceSnapshot[]> {
    const clauses: string[] = ['la.tenant_id = $1'];
    const values: unknown[] = [params.tenantId];

    if (params.walletId !== undefined) {
      values.push(params.walletId);
      clauses.push(`la.wallet_id = $${values.length}`);
    }
    if (params.chainId !== undefined) {
      values.push(parseChainId(params.chainId));
      clauses.push(`la.chain_id = $${values.length}`);
    }
    if (params.tokenAddress !== undefined) {
      values.push(normalizeEvmAddress(params.tokenAddress));
      clauses.push(`la.token_address = $${values.length}`);
    }

    const acctRes = await this.db.query<AccountRow>(
      `SELECT la.*
       FROM ledger_accounts la
       WHERE ${clauses.join(' AND ')}
       ORDER BY la.chain_id ASC, la.token_address ASC, la.code ASC`,
      values,
    );

    const out: AccountBalanceSnapshot[] = [];
    for (const row of acctRes.rows) {
      out.push(await this.getAccountBalance(params.tenantId, row.id));
    }
    return out;
  }

  public async verifyAllEntriesBalanced(tenantId: string): Promise<{
    totalEntries: number;
    unbalancedEntryIds: string[];
  }> {
    const res = await this.db.query<{
      id: string;
      line_count: unknown;
      debit_sum: unknown;
      credit_sum: unknown;
    }>(
      `SELECT
         je.id,
         COUNT(jl.id)::INTEGER AS line_count,
         COALESCE(SUM(CASE WHEN jl.side = 'debit' THEN jl.amount ELSE 0 END), 0) AS debit_sum,
         COALESCE(SUM(CASE WHEN jl.side = 'credit' THEN jl.amount ELSE 0 END), 0) AS credit_sum
       FROM journal_entries je
       LEFT JOIN journal_lines jl ON jl.journal_entry_id = je.id
       WHERE je.tenant_id = $1
       GROUP BY je.id`,
      [tenantId],
    );

    const unbalancedEntryIds: string[] = [];
    for (const row of res.rows) {
      const count = rowInt(row.line_count, 'line_count');
      const debits = rowBigInt(row.debit_sum, 'debit_sum');
      const credits = rowBigInt(row.credit_sum, 'credit_sum');
      if (count < 2 || debits !== credits) {
        unbalancedEntryIds.push(row.id);
      }
    }

    return {
      totalEntries: res.rows.length,
      unbalancedEntryIds,
    };
  }

  private async hydrateEntry(exec: QueryExecutor, row: JournalEntryRow): Promise<JournalEntry> {
    const linesRes = await exec.query<JournalLineRow>(
      `SELECT * FROM journal_lines WHERE journal_entry_id = $1 ORDER BY created_at ASC, id ASC`,
      [row.id],
    );
    return mapEntry(row, linesRes.rows.map(mapLine));
  }
}
