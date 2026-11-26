# Phase 2 Vertical Slice Exit Evidence

Date: 2026-11-26  
Scope: `docs/DESIGN_BRIEF.md` §5, §7, §8, §10, §11 (Phase 2)

## 1. Delivered Scope

Phase 2 implements the complete local payment orchestration vertical slice over an authenticated HTTP API and durable PostgreSQL-backed background worker, running against local REVM (`@nomicfoundation/edr 0.26.0`, `chainId: 31337`) and `LocalTestExternalSigner` with live networks, real funds, production signing, and the React dashboard deferred:

- **Schema migration** (`packages/treasury/src/db/migrations/003_phase2_auth_and_worker_queue.sql`):
  - `api_keys`: tenant-scoped SHA-256 hashed bearer tokens with `actor_id`, `actor_type` (`human` | `service`), RBAC `roles`, `revoked_at`, and `expires_at`.
  - `worker_jobs`: transactional job queue (`submit_payment_intent`, `reconcile_payment_intent`) keyed by tenant-scoped foreign key `(payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)`, partial active deduplication index `ux_worker_jobs_active_dedupe`, retry/backoff counters, `poll_count`, and `dead_lettered` support.
- **Tenant-scoped authentication & separate identities** (`packages/treasury/src/auth/auth-service.ts`):
  - Separates human creators (`payment:create`), human independent approvers (`payment:approve`), and service submitters (`payment:submit`), while preserving entity-level `approverId !== createdBy` dual-control enforcement even if a token has overlapping roles.
  - Enforces tenant isolation on every endpoint (`tenantId` always derived from the authenticated token; mismatched body/query `tenantId` returns `403 FORBIDDEN`, cross-tenant IDs return `404`).
- **HTTP API** (`services/api/src/server.ts`, `services/api/src/http-errors.ts`):
  - `GET /healthz`, `GET /readyz`
  - `POST /v1/payment-intents` (requires `Idempotency-Key`, creates intent and moves atomically to `pending_approval` by default)
  - `POST /v1/payment-intents/:id/request-approval`
  - `POST /v1/payment-intents/:id/approve` (requires `Idempotency-Key`, independent approver, payload digest & version binding)
  - `POST /v1/payment-intents/:id/reject` (requires `Idempotency-Key`)
  - `POST /v1/payment-intents/:id/submit` (requires `Idempotency-Key`, enqueues `worker_jobs` + `outbox_events` inside one transaction and returns `202 Accepted`)
  - `GET /v1/payment-intents/:id` & `GET /v1/payment-intents`
  - `GET /v1/balances` (returns base-unit string `finalizedBalance`, `provisionalDelta`, and `provisionalBalance`)
- **Durable background worker** (`services/worker/src/job-queue.ts`, `services/worker/src/worker-runner.ts`):
  - Claims pending jobs and expired-lease crashed jobs via `FOR UPDATE SKIP LOCKED`.
  - Uses `(claimed_by, attempt_count)` fencing tokens on completion, rescheduling, and failure.
  - Connects to existing `PaymentBroadcaster` (calling `recoverCrashedSubmission` if resuming `'signing'`/`'signed'` intents after crash) and `BroadcastRecoveryService` for inclusion/finality reconciliation.
  - Supports bounded retries with exponential backoff and `dead_lettered` state + `worker_job.dead_lettered` outbox event.

---

## 2. Reproducible Setup & Commands

Requires Node.js `>= 22` and npm. Live networks and real funds are disabled.

```bash
npm install
npm run build:contracts         # compiles contracts/MockUSDC.sol via solc 0.8.39
npm run typecheck               # strict TypeScript check across packages, services, tests, scripts
npm test                        # full suite: PGlite (19 tests) + real PostgreSQL 16 (8 tests)
npm run test:pglite             # PGlite suites only (tests/integration + tests/e2e)
npm run test:postgres           # real PostgreSQL 16 suites (DATABASE_URL or embedded-postgres)
npm run evidence:phase2         # reproducible HTTP API + Worker end-to-end run on PGlite
npm run evidence:phase2:postgres # reproducible HTTP API + Worker end-to-end run on PostgreSQL 16
```

To target an external PostgreSQL 16 server (as in CI), set `DATABASE_URL` before running `npm run test:postgres` or `npm run evidence:phase2:postgres`.

---

## 3. Verification Results (PGlite vs. Real PostgreSQL 16)

### Test Suites (`npm test`: 7 files, 27 / 27 passed)

- **PGlite (`npm run test:pglite`: 4 files, 19 / 19 passed)**:
  - Phase 1 suites (`14 / 14`): `assets-and-ledger.test.ts` (4), `payment-state-machine.test.ts` (3), `local-chain-recovery.test.ts` (7).
  - `tests/e2e/phase2-api-worker.test.ts` (`5 / 5`):
    1. Complete HTTP `create -> independent approval -> queued submission -> provisional inclusion -> finalization` with `GET /v1/balances` verifying provisional vs finalized consistency against on-chain balances.
    2. Auth/RBAC/tenant isolation: unauthenticated/invalid/revoked/expired tokens (`401`), wrong roles (`403`), dual-role self-approval blocked (`403 APPROVAL_POLICY_ERROR`), cross-tenant reads (`404`) and tenant override (`403`).
    3. Duplicate API request handling: missing `Idempotency-Key` (`400`), concurrent duplicate `create` (1 `201`, 1 `200 replayed`), payload conflict (`409 IDEMPOTENCY_CONFLICT`), concurrent duplicate `approve`, concurrent duplicate `submit` (1 `worker_jobs` row, 1 transfer).
    4. Concurrent workers (`workerA` + `workerB`) draining queued submissions + post-broadcast worker crash (`SimulatedWorkerTerminationError` before job completion) reclaiming expired lease cleanly with zero duplicate transfers.
    5. Bounded retries (3 attempts with exponential backoff) and dead-lettering (`dead_lettered` + `worker_job.dead_lettered` outbox event).

- **Real PostgreSQL 16 (`npm run test:postgres`: 3 files, 8 / 8 passed)**:
  - Phase 1 PG suites (`6 / 6`): `pg-concurrency-and-constraints.test.ts` (3), `pg-crash-replacement-reorg.test.ts` (3).
  - `tests/postgres/pg-phase2-api-worker.test.ts` (`2 / 2`, using separate TCP `PgDatabaseClient` pools per API server and worker):
    1. Full HTTP `create -> independent approval -> queued submission -> inclusion -> finalization` + auth/idempotency/outbox verification on real PostgreSQL 16.
    2. Concurrent workers (`workerA` + `workerB` on separate TCP pools) executing 4 queued intents simultaneously + multi-stage worker crash sequence (crash mid-broadcaster before RPC send -> second worker recovers & sends then crashes before marking job complete -> surviving third worker reclaims lease and finalizes with zero duplicate transfers).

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
| Total end-to-end runtime | `204.33 ms` | `168.16 ms` |

---

## 4. Unresolved Limitations & Deferred Scope

1. **Deferred to Phases 3–4 (unchanged)**:
   - React operator dashboard (`apps/web/`)
   - Continuous checkpointing chain indexer & unmatched/wrong-token inbound reconciliation queue (`GET /v1/reconciliation-cases`)
   - Outbound signed webhook delivery worker & accounting CSV/JSON exports
   - Production KMS/HSM/MPC signer integration, live testnets, live mainnet, and real funds
2. **Phase 2 operational boundaries**:
   - **No manual DLQ replay HTTP endpoint yet**: Dead-lettered `worker_jobs` emit `worker_job.dead_lettered` outbox events and preserve error details in PostgreSQL, but operator DLQ inspection/replay UI & admin endpoints wait for Phase 3.
   - **Simulated crash hooks vs. OS container kills**: Worker termination tests inject `SimulatedWorkerTerminationError` inside execution hooks so lease expiration and recovery execute deterministically in-process without waiting for multi-minute OS timeouts.
   - **Local EVM & test signer**: All EVM transactions execute on `@nomicfoundation/edr` (`chainId: 31337`) with Hardhat test keys.
