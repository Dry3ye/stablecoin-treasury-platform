# Phase 2 Vertical Slice Exit Evidence

Date: 2026-11-26  
Scope: `docs/DESIGN_BRIEF.md` §5, §7, §8, §10, §11 (Phase 2 + Hardening)

## 1. Delivered Scope

Phase 2 implements and hardens the local payment orchestration vertical slice over an authenticated HTTP API and durable PostgreSQL-backed background worker, running against local REVM (`@nomicfoundation/edr 0.26.0`, `chainId: 31337`), `LocalTestExternalSigner`, `PGlite`, and native `PostgreSQL 16` (with Phase 3 dashboard/indexer/webhooks, live networks, real funds, and production KMS/MPC signing paused/deferred):

- **Schema migrations** (`003_phase2_auth_and_worker_queue.sql` + `004_worker_lease_hardening.sql`):
  - `api_keys`: tenant-scoped SHA-256 hashed bearer tokens with `actor_id`, `actor_type` (`human` | `service`), RBAC `roles`, `revoked_at`, and `expires_at`.
  - `worker_jobs`: transactional job queue (`submit_payment_intent`, `reconcile_payment_intent`) keyed by tenant-scoped foreign key `(payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)`, partial active deduplication index `ux_worker_jobs_active_dedupe`, monotonic `lease_epoch` fencing column, expired-claim index `ix_worker_jobs_expired_claims`, retry/backoff counters, `poll_count`, and `dead_lettered` support.
- **Tenant-scoped authentication & separate identities** (`packages/treasury/src/auth/auth-service.ts`):
  - Separates human creators (`payment:create`), human independent approvers (`payment:approve`), and service submitters (`payment:submit`), while preserving entity-level `approverId !== createdBy` dual-control enforcement even if a token has overlapping roles.
  - Enforces tenant isolation on every endpoint (`tenantId` derived from authenticated token; mismatched body/query `tenantId` returns `403 FORBIDDEN`, cross-tenant IDs return `404`).
- **HTTP API** (`services/api/src/server.ts`, `services/api/src/http-errors.ts`):
  - `GET /healthz`, `GET /readyz`
  - `POST /v1/payment-intents` (requires `Idempotency-Key`, creates intent and moves atomically to `pending_approval` by default)
  - `POST /v1/payment-intents/:id/request-approval`
  - `POST /v1/payment-intents/:id/approve` (requires `Idempotency-Key`, independent approver, payload digest & version binding)
  - `POST /v1/payment-intents/:id/reject` (requires `Idempotency-Key`)
  - `POST /v1/payment-intents/:id/submit` (requires `Idempotency-Key`, enqueues `worker_jobs` + `outbox_events` inside one transaction and returns `202 Accepted`)
  - `GET /v1/payment-intents/:id` & `GET /v1/payment-intents`
  - `GET /v1/balances` (returns base-unit string `finalizedBalance`, `provisionalDelta`, and `provisionalBalance`)
- **Independent Signed Transaction Verification** (`packages/treasury/src/chain/tx-verification.ts`):
  - `verifySignedErc20TransferTransaction` decodes serialized RLP transaction bytes (`parseTransaction`), cryptographically recovers the ECDSA sender (`recoverTransactionAddress`), and verifies `txHash`, `type === 'eip1559'`, `chainId`, `nonce`, `to === tokenAddress`, `value === 0n`, `gasLimit`, `maxFeePerGas`, `maxPriorityFeePerGas`, and canonical ABI-decoded `transfer(recipient, amount)` calldata — never trusting metadata fields returned by an external signer without byte-level verification.
  - Executed before persisting `signing_requests` / `broadcast_attempts`, on fee-bumped replacements, before `rpc.sendRawTransaction` on initial/resumed attempts, and before rebroadcasting during recovery (`SignerBoundaryError` fails non-retryably as `dead_lettered` with zero DB signing writes and zero RPC calls).
- **Hardened Durable Worker & Standalone Process Runner** (`services/worker/src/job-queue.ts`, `services/worker/src/worker-runner.ts`, `services/worker/src/cli.ts`):
  - Claims pending jobs and expired-lease crashed jobs via `FOR UPDATE SKIP LOCKED`, incrementing `lease_epoch` monotonically on every claim.
  - Uses PostgreSQL `clock_timestamp()` as the single authoritative clock when no custom `nowFn` is injected (avoiding cross-process JS clock drift).
  - Separates healthy confirmation/mempool reconciliation polling (`poll_count`) from failure retries (`attempt_count` is restored on healthy `rescheduleReconcilePoll` via `GREATEST(0, attempt_count - 1)`, while `attempt_count` continues to bound RPC failures and crashed leases; `rebroadcast_still_uncertain` routes through retryable `ExternalRpcError` with exponential backoff; exceeding `maxReconcilePolls` transitions via non-retryable `ReconciliationRequiredError`).
  - Renews active leases periodically via `renewLease` heartbeat during long-running execution and enforces pre-side-effect `verifyLeaseOwnership` (`assertExecutionActive`) inside `PaymentBroadcaster` and `BroadcastRecoveryService` plus SQL fencing `WHERE status = 'claimed' AND claimed_by = ... AND lease_epoch = ... AND lease_expires_at > clock_timestamp()` on every worker state update.
  - Canonicalizes journal line ordering (`canonicalLinesForDigest` in `LedgerService.postJournalEntry`) so idempotent ledger replays during multi-poll confirmation reconciliation never depend on random UUID line ordering inside a transaction.
  - Includes standalone worker process entrypoint (`services/worker/src/cli.ts`) + `HttpJsonRpcEvmAdapter` (`packages/treasury/src/chain/viem-rpc-adapter.ts`).

---

## 2. Reproducible Setup & Commands

Requires Node.js `>= 22` and npm. Live networks and real funds are disabled.

```bash
npm ci
npm run build:contracts         # compiles contracts/MockUSDC.sol via solc 0.8.39
npm run typecheck               # strict TypeScript check across packages, services, tests, scripts
npm test                        # full suite: PGlite (22 tests) + real PostgreSQL 16 (12 tests)
npm run test:pglite             # PGlite suites only (tests/integration + tests/e2e)
npm run test:postgres           # real PostgreSQL 16 suites (DATABASE_URL or embedded-postgres)
npm run evidence:phase1         # Phase 1 fixture evaluation on PGlite
npm run evidence:phase1:postgres # Phase 1 fixture evaluation on PostgreSQL 16
npm run evidence:phase2         # reproducible HTTP API + Worker end-to-end run on PGlite
npm run evidence:phase2:postgres # reproducible HTTP API + Worker end-to-end run on PostgreSQL 16
```

To target an external PostgreSQL 16 server (as in CI), set `DATABASE_URL` before running `npm run test:postgres`, `npm run evidence:phase1:postgres`, or `npm run evidence:phase2:postgres`.

---

## 3. Verification Results (PGlite vs. Real PostgreSQL 16)

### Test Suites (`npm test`: 8 files, 34 / 34 passed)

- **PGlite (`npm run test:pglite`: 4 files, 22 / 22 passed)**:
  - Phase 1 suites (`14 / 14`): `assets-and-ledger.test.ts` (4), `payment-state-machine.test.ts` (3), `local-chain-recovery.test.ts` (7).
  - `tests/e2e/phase2-api-worker.test.ts` (`8 / 8`):
    1. Complete HTTP `create -> independent approval -> queued submission -> provisional inclusion -> finalization` with `GET /v1/balances`.
    2. Auth/RBAC/tenant isolation: invalid/revoked/expired tokens (`401`), wrong roles (`403`), dual-role self-approval blocked (`403 APPROVAL_POLICY_ERROR`), cross-tenant reads (`404`) and tenant override (`403`).
    3. Duplicate API request handling (`400` missing `Idempotency-Key`, concurrent `201`/`200` replay, `409 IDEMPOTENCY_CONFLICT`, single `worker_jobs` enqueue).
    4. Concurrent workers + post-broadcast worker crash simulation + recovery without duplicate transfer.
    5. Bounded retries (3 attempts with exponential backoff) and dead-lettering.
    6. **Regression**: 12+ confirmation polls (`finalityConfirmations = 12`, `maxAttempts = 3`) without exhausting retry attempts.
    7. **Regression**: tampered signer bytes rejected via `verifySignedErc20TransferTransaction` (`SIGNER_BOUNDARY_ERROR`, `dead_lettered`, `0` broadcasts).
    8. **Regression**: stalled worker lease expiry with active second worker fencing stalled worker (`outcome === 'fenced'`) before RPC send.

- **Real PostgreSQL 16 (`npm run test:postgres`: 4 files, 12 / 12 passed)**:
  - Phase 1 PG suites (`6 / 6`): `pg-concurrency-and-constraints.test.ts` (3, updated for migration `004`), `pg-crash-replacement-reorg.test.ts` (3).
  - `tests/postgres/pg-phase2-api-worker.test.ts` (`2 / 2`, separate TCP `PgDatabaseClient` pools per API and workers).
  - `tests/postgres/pg-worker-hardening-regressions.test.ts` (`4 / 4`, real PostgreSQL 16.16):
    1. **10+ confirmation polls (`finalityConfirmations = 12`, `maxAttempts = 3`)**: verified `13` total polls (mempool poll + 11 individual block confirmations + 1 injected transient RPC fault retry + final confirmation) completing with `pollCount === 13`, `attemptCount === 0` during healthy polling, balanced ledger entries, and exact on-chain balance (`42,000,000` base units). Also stress-tested 10 consecutive runs (`10 / 10` passed).
    2. **Incorrect signer responses**: verified all `10` byte-tampering vectors (`wrong_key_lying_metadata`, `wrong_recipient`, `wrong_amount`, `wrong_token_contract`, `nonzero_eth_value`, `wrong_chain_id`, `wrong_nonce`, `wrong_gas_fee`, `mismatched_tx_hash`, `corrupted_rlp`), E2E worker `dead_lettered` (`SIGNER_BOUNDARY_ERROR`, `0` signing rows, `0` broadcasts, `0` transfers), tampered replacement rejection (`replacePaymentTransaction`), AND `BroadcastRecoveryService.reconcilePaymentIntent` pre-rebroadcast raw byte verification.
    3. **Lease expiry with two active workers (separate TCP pools)**: verified (a) active heartbeat keeps a `230ms` healthy job alive under a `90ms` lease while active Worker B polls (`leaseEpoch === 1`), (b) stalled Worker A without heartbeat expires its `80ms` lease before broadcast while active Worker B reclaims (`leaseEpoch === 2`) and completes once (`1` RPC send, Worker A resolves `'fenced'`), (c) stalled Worker A after nonce reservation before signing fences cleanly before invoking `signer.signTransaction` (`signInvocationCount === 1`), and (d) stalled Worker A waking mid-flight while Worker B actively holds `leaseEpoch === 2` fences cleanly (`0` RPC sends by A) before Worker B completes (`1` RPC send total).
    4. **Actual OS worker process termination (`SIGKILL`)**: spawned real standalone Node child processes (`services/worker/src/cli.ts`) talking to real PostgreSQL 16 over TCP and `LocalEvmChain` over an HTTP JSON-RPC proxy:
       - Case A: killed child process via `SIGKILL` (`signal === 'SIGKILL'`, `code === null`) **after** `eth_sendRawTransaction` accepted/mined on-chain and before DB update; fresh OS survivor process reclaimed expired lease (`leaseEpoch === 2`), saw existing on-chain receipt without rebroadcasting, finalized (`1` `broadcast_attempts` row), and exited `0` on `SIGTERM`.
       - Case B: killed child process via `SIGKILL` **before** `eth_sendRawTransaction` reached chain; fresh OS survivor process safely broadcast exact persisted signed tx once, finalized (`1` `broadcast_attempts` row), and exited `0` on `SIGTERM`, with `0` unbalanced journal entries.

### End-to-End Evidence Runs (`npm run evidence:phase2` & `evidence:phase2:postgres`)

| Metric | PGlite (`0.6.0` / PG 19.0 WASM) | Real PostgreSQL (`16.16` TCP) |
| --- | --- | --- |
| Database engine | `pglite` | `postgresql-embedded` (`16.16`) & CI `postgres:16-alpine` |
| Unauthenticated request status | `401` | `401` |
| Creator self-approval status | `403` | `403` |
| API status progression | `pending_approval -> approved -> 202 queued -> included -> finalized` | `pending_approval -> approved -> 202 queued -> included -> finalized` |
| Balance at inclusion (`1` conf `< 3`) | `provisional=874500000`, `finalized=1000000000` | `provisional=874500000`, `finalized=1000000000` |
| Closing balance (`3` conf) | `874500000` (matches on-chain `874500000`) | `874500000` (matches on-chain `874500000`) |
| Recipient received (`MUSDC` base units) | `125500000` | `125500000` |
| Unbalanced journal entries | `0` (of `4` entries) | `0` (of `4` entries) |
| Unexplained ledger-vs-chain delta | `0` | `0` |
| Total end-to-end runtime | `227.24 ms` | `211.85 ms` |

---

## 4. Remaining Limitations & Deferred Scope

1. **Paused / Deferred Beyond Phase 2**:
   - React operator dashboard (`apps/web/`)
   - Continuous checkpointing block indexer & unmatched/wrong-token inbound reconciliation queue (`GET /v1/reconciliation-cases`)
   - Outbound signed webhook delivery worker & accounting CSV/JSON exports
   - Production HSM/KMS/MPC signer integration, live testnets, live mainnet, and real funds
2. **Remaining Technical & Operational Boundaries**:
   - **No manual DLQ inspection/replay HTTP endpoint yet**: Dead-lettered `worker_jobs` emit `worker_job.dead_lettered` outbox events and preserve error details in PostgreSQL, but operator DLQ replay/reset endpoints remain deferred until Phase 3.
   - **In-flight HTTP RPC call race window**: `assertExecutionActive` validates active worker lease ownership right before `signer.signTransaction`, before `persistSignedAttemptBeforeBroadcast`, and before `rpc.sendRawTransaction`. Once `eth_sendRawTransaction` bytes leave the socket, cancellation cannot abort an already-received RPC request; duplicate broadcast safety in that sub-millisecond window relies on `broadcast_attempts` PostgreSQL CAS (`persisted_before_broadcast -> broadcasting`) and single-nonce EVM idempotency.
   - **Standalone worker signer config & local EVM**: `services/worker/src/cli.ts` uses `LocalTestExternalSigner` (`SIGNER_KEYS_JSON`) against `@nomicfoundation/edr` / local JSON-RPC rather than hardware KMS/MPC enclave signing.
   - **Reconciliation poll ceiling**: Healthy confirmation polls remain bounded by `TreasuryWorker`'s `maxReconcilePolls` (default `100`); transactions delayed beyond `maxReconcilePolls * reconcilePollDelayMs` require explicit operator/service intervention after transitioning to `dead_lettered` (`RECONCILIATION_REQUIRED`).
