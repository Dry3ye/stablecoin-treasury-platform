# ADR 0003: PostgreSQL Schema and Embedded PGlite Harness

- **Status**: Accepted (Phase 1)
- **Date**: 2026-11-26
- **Owner**: Platform Engineering (Phase 1 foundation)
- **Relates to**: `docs/DESIGN_BRIEF.md` §5, §6, §8

## Context

`docs/DESIGN_BRIEF.md` proposes PostgreSQL for durable transactional state, uniqueness constraints, and atomic outbox persistence alongside business transitions. Local and CI runs require zero-dependency reproducibility without sacrificing PostgreSQL-specific constraints and triggers.

## Decision

1. **Single PostgreSQL DDL (`001_phase1_foundation.sql`)**: Uses PostgreSQL `NUMERIC(78, 0)` (exact uint256 range), `JSONB` outbox/fee payloads, partial unique indexes (`WHERE status = 'active'`), composite foreign keys enforcing `(tenant_id, chain_id, token_address)` consistency, `BEFORE UPDATE OR DELETE` immutability triggers on `journal_entries` / `journal_lines`, and `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` verifying double-entry debit/credit equality at transaction commit.
2. **Dual driver abstraction (`DatabaseClient`)**:
   - `PgliteDatabaseClient` (`@electric-sql/pglite 0.6.0`) runs real WASM PostgreSQL in-process for deterministic local evaluation and Vitest integration suites.
   - `PgDatabaseClient` (`pg 8.23.1`) connects to external PostgreSQL servers when `DATABASE_URL` is provided in future phases.

## Consequences

- Database-level invariants (immutability, commit-time balance check, asset isolation, nonce uniqueness) are genuinely enforced by PostgreSQL rather than mocked in memory.
- Running `npm test` and `npm run evidence:phase1` requires zero external Docker or Postgres daemon setup.

## Rejected Alternatives

- **In-memory TypeScript Maps / mock repositories**: Rejected because race conditions, partial unique indexes, `FOR UPDATE` locking, and trigger invariants cannot be faithfully tested against JS Maps.
- **SQLite (`node:sqlite`)**: Rejected because SQLite lacks `NUMERIC(78, 0)` arbitrary precision (falling back to 64-bit integer / IEEE-754 float), `DEFERRABLE` constraint triggers, and `SELECT ... FOR UPDATE`, creating schema drift from production PostgreSQL.
