# Phase 1 Foundation Exit Evidence

Date: 2026-11-26  
Scope: `docs/DESIGN_BRIEF.md` §11 (Phase 1) and §15 (Immediate next task)

## What Was Executed and Verified

All checks below ran against real WASM PostgreSQL (`@electric-sql/pglite 0.6.0`), real REVM local EVM (`@nomicfoundation/edr 0.26.0`, `chainId: 31337`), and compiled Solidity 0.8.39 `MockUSDC` bytecode (`contracts/MockUSDC.sol`).

### 1. Typechecking and Integration Test Suite

- `npm run typecheck` (`tsc --noEmit` with `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`): **0 errors**.
- `npm test` (`vitest run`): **3 test files, 14 / 14 tests passed, 0 failed**:
  - `tests/integration/assets-and-ledger.test.ts` (**4 / 4 passed**): strict integer base-unit validation (`uint256` safe), exact decimal conversion, asset identity by `(chainId, tokenAddress)` rather than symbol, distinct provisional vs finalized balances, compensating reversals, and PostgreSQL trigger enforcement rejecting unbalanced commits, mixed-asset lines, and `UPDATE`/`DELETE` mutations.
  - `tests/integration/payment-state-machine.test.ts` (**3 / 3 passed**): state transition guards, concurrent idempotent intent creation + payload collision rejection, independent approver checks, approval digest binding & invalidation on mutation, expiry handling, and optimistic `version` locking.
  - `tests/integration/local-chain-recovery.test.ts` (**7 / 7 passed**):
    1. Happy path `approved -> signed -> submitted -> included (provisional) -> finalized` with balanced provisional and finalized ledger entries.
    2. 3 concurrent duplicate `submitPaymentIntent` calls -> 1 `SigningRequest`, 1 `BroadcastAttempt`, 1 `NonceLease`, 1 on-chain transfer, and safe post-submission replay.
    3. Broadcast timeout *after* RPC node accepted tx -> `unknown` state blocks blind retry -> recovery reconciles persisted `tx_hash` to `finalized` with 0 duplicate transfers.
    4. Broadcast timeout *before* RPC node accepted tx -> recovery verifies missing `tx_hash` and safe on-chain nonce -> rebroadcasts exact persisted signed tx once without re-signing.
    5. Stuck pending tx replacement -> fee-bumped replacement reuses single leased nonce linked to the same `PaymentIntent`.
    6. Reverted on-chain transfer (`InsufficientBalance`), crash recovery between pre-broadcast persistence and RPC send, and provisional `included` reorg compensation (`evm_revert` -> `reorged` + append-only reversal).
    7. Two distinct concurrent intents sharing one signer/chain receive sequential nonces (`0`, `1`) and both finalize cleanly.

### 2. Versioned Fixture Evaluation (`npm run evidence:phase1`)

Fixture: `tests/fixtures/phase1-scenarios.v1.json` (version `1.0.0`)

Measured summary from `npm run evidence:phase1` (`2026-11-26T12:14:29.461Z`):

| Metric | Measured Result |
| --- | --- |
| Total fixture scenarios evaluated | 6 |
| Passed / Failed | 6 / 0 |
| Duplicate settlements | 0 |
| Unbalanced journal entries | 0 (across 8 posted entries) |
| Unexplained treasury ledger-vs-chain difference | `0` base units |
| Scenario latency p50 / p95 (local in-process) | `52.09 ms` / `75.60 ms` |
| Treasury opening balance (`MockUSDC`, 6 decimals) | `1000000000` (`1000.000000 MUSDC`) |
| Settled outbound transfers | `270875000` (`270.875000 MUSDC`) |
| On-chain closing balance == Ledger finalized == Ledger provisional | `729125000` (`729.125000 MUSDC`) |

Per-scenario breakdown:

| Scenario ID | Expected | Actual | Gas Used | Duplicate Settlements | Result |
| --- | --- | --- | --- | --- | --- |
| `scn_01_happy_path_finality` | `finalized` | `finalized` | `51305` | `0` | Pass |
| `scn_02_duplicate_submit_concurrency` | `finalized` | `finalized` | `51317` | `0` | Pass |
| `scn_03_timeout_after_rpc_accept` | `finalized` | `finalized` | `34205` | `0` | Pass |
| `scn_04_timeout_before_rpc_accept` | `finalized` | `finalized` | `34217` | `0` | Pass |
| `scn_05_same_nonce_replacement` | `finalized` | `finalized` | `34193` | `0` | Pass |
| `scn_06_insufficient_balance_revert` | `failed` | `failed` | `24349` | `0` | Pass |

## Not Yet Implemented (Deferred to Phases 2–4)

In accordance with `docs/DESIGN_BRIEF.md` §15 ("Do not mark future features as implemented"):

- HTTP/REST API server (`services/api/`) and authentication/RBAC middleware
- Background job scheduler & continuous checkpointing block indexer (`services/worker/`)
- Reconciliation queue for unmatched/wrong-token inbound deposits
- Signed outbound webhooks and accounting exports
- Operator React UI (`apps/web/`)
- Real external KMS/MPC/HSM signer integration and live EVM testnet deployment
- Production compliance, customer onboarding, security review, and pilot SLA targets (remaining open in §14)
