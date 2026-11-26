# Phase 1 Foundation Exit Evidence

Date: 2026-11-26  
Scope: `docs/DESIGN_BRIEF.md` §11 (Phase 1) and §15 (Immediate next task)

## Executive Summary

Phase 1 foundation checks have now been executed and verified against **both** persistence engines—zero-setup WASM PostgreSQL (`@electric-sql/pglite 0.6.0`) **and** native `PostgreSQL 16.16` over TCP (`pg` / `PgDatabaseClient`)—together with compiled Solidity 0.8.39 `MockUSDC` bytecode running on local REVM (`@nomicfoundation/edr 0.26.0`, `chainId: 31337`). Live networks and real funds remain disabled.

---

## 1. PGlite vs. Real PostgreSQL 16 Verification Results

### A. PGlite (`@electric-sql/pglite 0.6.0` / PostgreSQL 19.0 WASM)

- Command: `npm run test:pglite`
- Result: **3 test files, 14 / 14 tests passed, 0 failed**:
  - `tests/integration/assets-and-ledger.test.ts` (**4 / 4 passed**): strict `uint256`-safe integer base-unit validation, exact decimal conversions, composite `(chainId, tokenAddress)` asset identity, distinct `provisional` vs `finalized` balances, compensating reversals, and SQL trigger rejection of unbalanced entries, mixed-asset lines, and `UPDATE`/`DELETE` mutations.
  - `tests/integration/payment-state-machine.test.ts` (**3 / 3 passed**): state transition guards, idempotent intent creation + payload collision rejection, independent approver checks, SHA-256 approval payload binding + invalidation on mutation, expiry transitions, and optimistic `version` locking.
  - `tests/integration/local-chain-recovery.test.ts` (**7 / 7 passed**): happy-path finality, concurrent duplicate submission deduplication, broadcast timeouts *after* and *before* RPC acceptance, fee-bumped replacement sharing one nonce lease, reverted on-chain transfer (`InsufficientBalance`), crash recovery between pre-broadcast persistence and RPC send, provisional reorg compensation, and sequential nonce allocation across concurrent intents.

### B. Real PostgreSQL 16 (`PostgreSQL 16.16` over TCP via `PgDatabaseClient`)

- Command: `npm run test:postgres`
  - Verified locally under **both** `embedded-postgres` (`PostgreSQL 16.16`) and an external TCP daemon via `DATABASE_URL` (identical harness mode used by `.github/workflows/ci.yml` with `postgres:16-alpine`).
- Result: **2 test files, 6 / 6 tests passed, 0 failed**:
  - `tests/postgres/pg-concurrency-and-constraints.test.ts` (**3 / 3 passed**):
    1. **Migrations & distinct TCP backends**: applies `001_phase1_foundation.sql` and `002_cross_tenant_hardening.sql` on real PostgreSQL 16 and proves concurrent transactions execute on distinct PostgreSQL backend PIDs (`pg_backend_pid()`).
    2. **Multi-connection concurrency**: across 3 separate TCP `PgDatabaseClient` pools:
       - Simultaneous `createPaymentIntent` sharing an `idempotencyKey` and identical payload resolves to 1 created row + 2 clean replays.
       - Simultaneous `createPaymentIntent` sharing an `idempotencyKey` with conflicting payload resolves 1 and rejects the rival connection with `IdempotencyConflictError`.
       - Simultaneous `submitPaymentIntent` for 3 distinct approved intents sharing 1 signer serializes on `signer_nonces ... FOR UPDATE`, allocating exact sequential nonces `[0, 1, 2]` with zero duplicates/gaps and zero lost transfers; concurrent duplicate submission of one intent settles exactly once.
    3. **Direct raw-SQL constraint verification** (bypassing TypeScript services):
       - Rejects unbalanced journal entries (`500` debit vs `499` credit; single-line entry) at `COMMIT`.
       - Rejects mixed-asset `journal_lines` and cross-asset `journal_entries.reverses_entry_id` references via composite foreign keys.
       - Rejects `UPDATE` and `DELETE` on both `journal_entries` and `journal_lines` via `stp_prevent_journal_mutation`.
       - Rejects cross-tenant references across `payment_intents -> wallets`, `approvals -> payment_intents`, `broadcast_attempts -> signing_requests`, `ledger_accounts -> wallets`, `journal_entries.reverses_entry_id`, `journal_lines`, and `nonce_leases -> wallets`.
  - `tests/postgres/pg-crash-replacement-reorg.test.ts` (**3 / 3 passed**):
    1. **4-point crash injection & restart recovery**: injects crashes (1) after nonce reservation, (2) after signing before persisting `signing_requests`, (3) immediately before RPC broadcast, and (4) after RPC acceptance before DB records `'submitted'`; restarts with fresh TCP connections and `PaymentBroadcaster` instances (`recoverCrashedSubmission`), proving 0 re-signings after stage 3, 0 duplicate RPC sends after stage 4, sequential nonces `[0, 1, 2, 3]`, balanced ledger audit, and exact `4 * amount` transferred.
    2. **Replacement & inclusion race**: verifies fee-bumped replacement attempt 2 finalizing (`attempt 1 -> 'replaced'`) as well as race recovery when attempt 1 mines first (`attempt 1 -> 'finalized'`, `attempt 2 -> 'replaced'`).
    3. **Reorg reversal & canonical fork reinclusion**: with `finalityConfirmations = 3`, confirms provisional inclusion in block A -> `evm_revert` reorg triggers compensating reversal (`provisionalBalance` restored, `intent.status = 'reorged'`) -> canonical fork advances and re-includes the exact same `txHash` in block B (`blockHashB !== blockHashA`) -> posts new block-scoped provisional hold -> reaches finality (`confirmations = 3`) -> reverses block B provisional hold and posts finalized settlement (`6` balanced entries total, `unbalancedEntryIds = []`, exact `1 * amount` transferred).

- TypeScript strict check (`npm run typecheck`): **0 errors**.

---

## 2. Versioned Fixture Evaluation (`npm run evidence:phase1` vs `evidence:phase1:postgres`)

Fixture: `tests/fixtures/phase1-scenarios.v1.json` (version `1.0.0`, 6 deterministic scenarios on `chainId: 31337`, `MockUSDC`, `finalityConfirmations: 3`).

| Metric | PGlite (`0.6.0` / PG 19.0 WASM) | Real PostgreSQL (`16.16` TCP) |
| --- | --- | --- |
| Evaluated timestamp (UTC) | `2026-11-26T12:52:08.518Z` | `2026-11-26T12:52:10.367Z` (embedded) / `12:52:20.669Z` (`DATABASE_URL`) |
| Passed / Failed scenarios | `6 / 0` | `6 / 0` |
| Duplicate settlements | `0` | `0` |
| Unbalanced journal entries | `0` (of `8` entries) | `0` (of `8` entries) |
| Ledger-vs-chain unexplained delta | `0` base units | `0` base units |
| Scenario latency p50 / p95 | `54.78 ms` / `68.86 ms` | `46.17 ms` / `58.07 ms` (embedded) / `43.48 ms` / `69.70 ms` (`DATABASE_URL`) |
| Opening -> Outflow -> Closing | `1000000000` -> `270875000` -> `729125000` | `1000000000` -> `270875000` -> `729125000` |

Per-scenario outcomes (identical across both PGlite and PostgreSQL 16):

| Scenario ID | Expected | Actual | Gas Used | Duplicate Settlements | Result |
| --- | --- | --- | --- | --- | --- |
| `scn_01_happy_path_finality` | `finalized` | `finalized` | `51305` | `0` | Pass |
| `scn_02_duplicate_submit_concurrency` | `finalized` | `finalized` | `51317` | `0` | Pass |
| `scn_03_timeout_after_rpc_accept` | `finalized` | `finalized` | `34205` | `0` | Pass |
| `scn_04_timeout_before_rpc_accept` | `finalized` | `finalized` | `34217` | `0` | Pass |
| `scn_05_same_nonce_replacement` | `finalized` | `finalized` | `34193` | `0` | Pass |
| `scn_06_insufficient_balance_revert` | `failed` | `failed` | `24349` | `0` | Pass |

---

## 3. CI Verification Configuration

`.github/workflows/ci.yml` runs on `push` to `main` and all `pull_request` events:
- Services: `postgres:16-alpine` exposed on `127.0.0.1:5432` with healthcheck (`pg_isready`).
- Steps: contract build -> `npm run typecheck` -> `npm run test:pglite` -> `npm run test:postgres` (against `DATABASE_URL`) -> `npm run evidence:phase1` -> `npm run evidence:phase1:postgres` (against `DATABASE_URL`).
- Executed on PR #2 against `postgres:16-alpine` (run `45823925896`, all steps passed in `1m34s`).

---

## 4. Unresolved Limitations

The following boundaries and limitations remain intentionally unresolved at the end of Phase 1:

1. **In-process REVM vs. multi-node P2P network**: Chain tests execute against `@nomicfoundation/edr` (`chainId: 31337`), where `evm_snapshot` / `evm_revert` deterministically models reorgs and `FaultInjectableRpcAdapter` models RPC timeouts; multi-client gossip propagation delays, JSON-RPC load balancer inconsistency across stale read replicas, and real EVM gas auction volatility are not exercised until testnet runs (Phase 3).
2. **Test-only local external signer**: `LocalTestExternalSigner` satisfies `ExternalSignerAdapter` with deterministic Hardhat test keys; remote HSM/KMS/MPC network latency, partial outages, and signer key rotation ceremonies are unimplemented.
3. **Hook-injected crash simulation vs. OS `SIGKILL`**: The 4-stage crash tests inject deterministic exceptions at exact persistence/RPC boundaries and restart using fresh `PgDatabaseClient` pools and service instances reading strictly from PostgreSQL, rather than killing separate OS worker processes mid-syscall via `SIGKILL`.
4. **No autonomous scheduler loop yet**: Recovery requires explicit invocation of `PaymentBroadcaster.recoverCrashedSubmission` or `BroadcastRecoveryService.reconcilePaymentIntent`; durable outbox/reconciliation worker scheduling is deferred to Phase 2 (`services/worker/`).
5. **Per-tenant wallet address ownership constraint**: Migration `002_cross_tenant_hardening.sql` binds `(tenant_id, signer_address)` on `nonce_leases` and `signing_requests` to `wallets(tenant_id, address)`. Two distinct tenants cannot share a single pooled omnibus EOA unless that constraint is explicitly relaxed in a future migration.
6. **Live networks and real funds disabled**: Only local `chainId: 31337` is configured and tested; production network routing, gas management under real fee markets, and custody/signing operations remain disabled until Phases 3–4.

---

## 5. Deferred to Phases 2–4

Per `docs/DESIGN_BRIEF.md` §15 ("Do not mark future features as implemented"):

- HTTP/REST API server (`services/api/`) and authentication/RBAC middleware
- Background job scheduler & continuous checkpointing block indexer (`services/worker/`)
- Reconciliation queue for unmatched/wrong-token inbound deposits
- Signed outbound webhooks and accounting exports
- Operator React UI (`apps/web/`)
- Real external KMS/MPC/HSM signer integration and live EVM testnet deployment
- Production compliance, customer onboarding, security review, and pilot SLA targets (§14)
