import { z } from 'zod';
import {
  ChainIdSchema,
  EvmAddressSchema,
  PositiveBaseUnitsSchema,
  makeAssetKey,
  normalizeEvmAddress,
  parseChainId,
  parsePositiveBaseUnits,
  type AssetKey,
  type ChainId,
  type EvmAddress,
} from './assets.js';
import { AssetMismatchError, UnbalancedJournalError } from './errors.js';

export type PostingTier = 'provisional' | 'finalized';
export type LedgerAccountType = 'asset' | 'liability' | 'clearing' | 'expense' | 'equity';
export type JournalSide = 'debit' | 'credit';

export const CreateLedgerAccountInputSchema = z.object({
  id: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  code: z.string().min(1).max(128),
  accountType: z.enum(['asset', 'liability', 'clearing', 'expense', 'equity']),
  chainId: ChainIdSchema,
  tokenAddress: EvmAddressSchema,
  walletId: z.string().min(1).nullable().optional(),
});

export type CreateLedgerAccountInput = z.input<typeof CreateLedgerAccountInputSchema>;

export interface LedgerAccount {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly accountType: LedgerAccountType;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: AssetKey;
  readonly walletId: string | null;
  readonly createdAt: string;
}

export const JournalLineInputSchema = z.object({
  accountId: z.string().min(1),
  chainId: ChainIdSchema,
  tokenAddress: EvmAddressSchema,
  side: z.enum(['debit', 'credit']),
  amount: PositiveBaseUnitsSchema,
});

export type JournalLineInput = z.input<typeof JournalLineInputSchema>;

export const PostJournalEntryInputSchema = z.object({
  id: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  chainId: ChainIdSchema,
  tokenAddress: EvmAddressSchema,
  postingTier: z.enum(['provisional', 'finalized']),
  referenceType: z.string().min(1).max(64),
  referenceId: z.string().min(1).max(128),
  reversesEntryId: z.string().min(1).nullable().optional(),
  description: z.string().min(1).max(512),
  idempotencyKey: z.string().min(1).max(255),
  lines: z.array(JournalLineInputSchema).min(2),
});

export type PostJournalEntryInput = z.input<typeof PostJournalEntryInputSchema>;

export interface NormalizedJournalLineInput {
  readonly accountId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly side: JournalSide;
  readonly amount: bigint;
}

export interface NormalizedPostJournalEntryInput {
  readonly id?: string;
  readonly tenantId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: AssetKey;
  readonly postingTier: PostingTier;
  readonly referenceType: string;
  readonly referenceId: string;
  readonly reversesEntryId: string | null;
  readonly description: string;
  readonly idempotencyKey: string;
  readonly lines: ReadonlyArray<NormalizedJournalLineInput>;
}

export interface JournalLine {
  readonly id: string;
  readonly tenantId: string;
  readonly journalEntryId: string;
  readonly accountId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly side: JournalSide;
  readonly amount: bigint;
  readonly createdAt: string;
}

export interface JournalEntry {
  readonly id: string;
  readonly tenantId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: AssetKey;
  readonly postingTier: PostingTier;
  readonly referenceType: string;
  readonly referenceId: string;
  readonly reversesEntryId: string | null;
  readonly description: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly lines: ReadonlyArray<JournalLine>;
}

export interface AccountBalanceSnapshot {
  readonly accountId: string;
  readonly tenantId: string;
  readonly code: string;
  readonly accountType: LedgerAccountType;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: AssetKey;
  readonly finalizedBalance: bigint;
  readonly provisionalDelta: bigint;
  readonly provisionalBalance: bigint;
}

/**
 * Normalizes and validates double-entry ledger invariants:
 * 1) Minimum two lines.
 * 2) Strict integer positive base units (> 0n) per line.
 * 3) Every line matches the entry's (chainId, tokenAddress) — never mixes currencies/assets.
 * 4) Total debits === total credits in exact bigint base units.
 */
export function validateAndNormalizeJournalEntryInput(
  raw: PostJournalEntryInput,
): NormalizedPostJournalEntryInput {
  const entryChainId = parseChainId(raw.chainId);
  const entryTokenAddress = normalizeEvmAddress(raw.tokenAddress);

  if (raw.lines.length < 2) {
    throw new UnbalancedJournalError('Journal entry requires at least 2 lines', {
      lineCount: raw.lines.length,
    });
  }

  let debitTotal = 0n;
  let creditTotal = 0n;
  const normalizedLines: NormalizedJournalLineInput[] = [];

  for (const line of raw.lines) {
    const lineChainId = parseChainId(line.chainId);
    const lineTokenAddress = normalizeEvmAddress(line.tokenAddress);
    if (lineChainId !== entryChainId || lineTokenAddress !== entryTokenAddress) {
      throw new AssetMismatchError(
        `Journal line asset (${lineChainId}, ${lineTokenAddress}) does not match entry asset (${entryChainId}, ${entryTokenAddress})`,
        {
          entryChainId,
          entryTokenAddress,
          lineChainId,
          lineTokenAddress,
        },
      );
    }

    const amount = parsePositiveBaseUnits(line.amount);
    if (line.side === 'debit') {
      debitTotal += amount;
    } else {
      creditTotal += amount;
    }

    normalizedLines.push({
      accountId: line.accountId,
      chainId: lineChainId,
      tokenAddress: lineTokenAddress,
      side: line.side,
      amount,
    });
  }

  if (debitTotal !== creditTotal) {
    throw new UnbalancedJournalError(
      `Journal entry does not balance for asset (${entryChainId}, ${entryTokenAddress}): debits=${debitTotal.toString()}, credits=${creditTotal.toString()}`,
      {
        chainId: entryChainId,
        tokenAddress: entryTokenAddress,
        debitTotal: debitTotal.toString(),
        creditTotal: creditTotal.toString(),
      },
    );
  }

  return {
    ...(raw.id !== undefined ? { id: raw.id } : {}),
    tenantId: raw.tenantId,
    chainId: entryChainId,
    tokenAddress: entryTokenAddress,
    assetKey: makeAssetKey(entryChainId, entryTokenAddress),
    postingTier: raw.postingTier,
    referenceType: raw.referenceType,
    referenceId: raw.referenceId,
    reversesEntryId: raw.reversesEntryId ?? null,
    description: raw.description,
    idempotencyKey: raw.idempotencyKey,
    lines: normalizedLines,
  };
}
