# ADR 0004: Asset-Safe Integer Amounts and Ledger Invariants

- **Status**: Accepted (Phase 1)
- **Date**: 2026-11-26
- **Owner**: Platform Engineering (Phase 1 foundation)
- **Relates to**: `docs/DESIGN_BRIEF.md` §8, §15

## Context

JavaScript `number` loses integer precision above `2^53 - 1`, and ERC-20 amounts span `uint256` (`0` to `2^256 - 1`). Mixing assets or mutating historical accounting entries violates financial auditability.

## Decision

1. **Strict base-unit `bigint` domain primitives** (`packages/contracts/src/assets.ts`): `parseBaseUnits` rejects floats, scientific notation, whitespace, negatives, and values `> MAX_UINT256`. Display-to-base-unit conversion (`parseDisplayAmountToBaseUnits`) uses pure string padding/slicing and rejects fractional precision exceeding `asset.decimals`.
2. **Per-asset double-entry ledger** (`LedgerService`): Every `JournalEntry` belongs to exactly one `(tenantId, chainId, tokenAddress)` and requires `>= 2` positive lines where `SUM(debit) === SUM(credit)`. Both TypeScript (`validateAndNormalizeJournalEntryInput`) and PostgreSQL (composite foreign keys + deferred commit trigger) enforce this.
3. **Append-only with provisional vs finalized tiers**: Entries specify `postingTier: 'provisional' | 'finalized'`. Corrections or promotions from provisional inclusion to finality or reorg compensation post compensating reversal entries (`reversesEntryId`) rather than updating or deleting existing rows. `getWalletAssetBalances` reports `finalizedBalance`, `provisionalDelta`, and `provisionalBalance` separately.

## Consequences

- Large `uint256` values execute losslessly across TypeScript (`bigint`), JSON canonical digests (decimal strings), and PostgreSQL (`NUMERIC(78, 0)`).
- Full audit trail exists from opening funding through provisional inclusion, reorg compensation, and final settlement.

## Rejected Alternatives

- **Decimal libraries or JS `number` cents**: Rejected because ERC-20 base units are naturally `uint256` integers and mixing arbitrary decimal scales across tokens increases rounding bugs.
- **Mutable journal status (`UPDATE journal_entries SET tier = 'finalized'`)**: Rejected because §8 mandates append-only journals with compensating entries and distinct provisional/finalized reporting.
