# Stablecoin Treasury and Settlement Platform

Reliable payment orchestration, transaction reconciliation and treasury visibility for supported stablecoin networks.

> Status: Phase 2 vertical slice implemented (26 November 2026) on a local simulated EVM (`chainId: 31337`), embedded `PGlite`, and real `PostgreSQL 16`. React dashboard UI (`apps/web/`), continuous block indexer, inbound reconciliation queue, outbound webhooks, accounting exports, external KMS/MPC signing, and live testnet/production networks remain **not implemented**. Do not use this local prototype with real funds.

## Product purpose

Blockchain transaction submission does not by itself provide business payment correctness. Teams need clear payment states, ledger integrity, approval controls and reconciliation after uncertain network outcomes.

## Intended customer

Fintechs, marketplaces and finance teams already operating stablecoin payment workflows.

## First commercial scope

A non-custodial payment orchestration and reconciliation service for one EVM test network and one explicitly configured test token, followed by one customer-approved production integration.

## What runs right now (Phases 1 & 2)

Implemented and verified locally per `docs/DESIGN_BRIEF.md` §5–§11:

- **Asset-safe integer amounts & asset identity** (`packages/contracts/src/assets.ts`): `uint256`-safe `bigint` base-unit validation, exact decimal string formatting/parsing, and composite `(chainId, tokenAddress)` asset identity (symbols never establish identity).
- **Double-entry append-only ledger** (`packages/treasury/src/ledger/`): per-asset balanced journal postings (`debits === credits`), distinct `provisional` vs `finalized` balances, compensating reversal entries, and PostgreSQL immutability + deferred commit-time balance triggers (`001_phase1_foundation.sql` + `002_cross_tenant_hardening.sql`).
- **Payment intent state machine & approval binding** (`packages/treasury/src/payments/`): idempotent intent creation with request digest verification, independent approver enforcement, SHA-256 approval payload digest binding that invalidates approvals on mutation, expiry transitions, optimistic `version` locking, and transactional outbox events.
- **External signer boundary & nonce coordination** (`packages/treasury/src/signer/`): `ExternalSignerAdapter` interface keeping private keys outside core domain state (`LocalTestExternalSigner`), plus PostgreSQL `FOR UPDATE` nonce leases per `(signer_address, chain_id)` linked to one `PaymentIntent`.
- **Pre-broadcast durability, duplicate protection & timeout recovery** (`packages/treasury/src/chain/`): persists signed `tx_hash`, `signed_raw_tx`, and `nonce` before calling `eth_sendRawTransaction`; blocks concurrent duplicate broadcasts via atomic claim; transitions timeouts to `unknown`; reconciles via on-chain receipt/mempool/nonce on local REVM (`@nomicfoundation/edr`) running compiled `contracts/MockUSDC.sol`.
- **Tenant-scoped HTTP API & RBAC** (`packages/treasury/src/auth/`, `services/api/`): SHA-256 hashed bearer tokens separating `human` creators, `human` independent approvers, and `service` submitters (`003_phase2_auth_and_worker_queue.sql`); endpoints for `POST /v1/payment-intents`, `POST /v1/payment-intents/:id/approve`, `POST /v1/payment-intents/:id/reject`, `POST /v1/payment-intents/:id/submit`, `GET /v1/payment-intents/:id`, `GET /v1/balances`, `/healthz`, and `/readyz` with strict `Idempotency-Key` and Zod validation.
- **Durable transactional worker** (`services/worker/`): enqueues `submit_payment_intent` inside the API submission transaction, claims work across concurrent workers via `FOR UPDATE SKIP LOCKED` with `(claimed_by, attempt_count)` fencing, recovers crashed leases via `recoverCrashedSubmission`, tracks inclusion -> finality polling, and enforces bounded retries with `dead_lettered` outbox events.

## Planned capabilities (not yet implemented)

Scheduled for Phases 3–4 in `docs/DESIGN_BRIEF.md`:

- React operator UI (`apps/web/`).
- Continuous checkpointing block indexer & unmatched/wrong-token inbound reconciliation queue (`GET /v1/reconciliation-cases`).
- Signed outbound webhooks and accounting exports.
- Live testnet external signer integration, operational drills, and independent security review.

## Repository contents

- `contracts/`: `MockUSDC.sol` (6-decimal local test ERC-20) and compiled artifact under `contracts/artifacts/MockUSDC.json`.
- `packages/contracts/`: shared Zod schemas, domain error types, asset/amount primitives, canonical digests, state machine rules, and adapter interfaces.
- `packages/treasury/`: PostgreSQL schema/migrations (`001`–`004`, `PGlite` and `pg`), auth service, ledger service, payment intent service, nonce coordinator, local external signer, local EVM harness, independent signed transaction verifier, broadcaster, and broadcast-timeout recovery service.
- `services/api/`: authenticated HTTP API (`@stp/api`) exposing payment creation, approval, rejection, queued submission, status, and balance endpoints.
- `services/worker/`: durable PostgreSQL-backed background worker (`@stp/worker`) with `SKIP LOCKED` claims, monotonic `lease_epoch` fencing, active lease heartbeats, standalone CLI entrypoint (`cli.ts`), bounded retries, dead-lettering, and broadcaster/recovery integration.
- `tests/fixtures/`: versioned synthetic evaluation fixtures (`phase1-scenarios.v1.json`).
- `tests/integration/`: Vitest integration suites on `PGlite` covering ledger/DB invariants, state machine/approvals, and local EVM duplicate-submission/timeout/reorg recovery.
- `tests/e2e/`: End-to-end HTTP API + worker + local EVM tests on `PGlite`.
- `tests/postgres/`: Vitest suites on native `PostgreSQL 16` (`DATABASE_URL` or `embedded-postgres`) covering Phase 1 multi-connection concurrency/constraints/crash/reorg and Phase 2 API/worker E2E.
- `.github/workflows/ci.yml`: CI pipeline running typecheck, `PGlite` tests, real `postgres:16-alpine` tests, and deterministic Phase 1 & Phase 2 evidence runs on both databases.
- `scripts/`: `compile-contracts.ts` (`solc 0.8.39`), `run-phase1-evidence.ts`, and `run-phase2-evidence.ts`.
- `docs/DESIGN_BRIEF.md`: product scope, architecture, domain model, invariants, evaluation, delivery phases and open decisions.
- `docs/decisions/`: numbered architecture decisions (`0001`–`0005`).
- `docs/PHASE1_EVIDENCE.md` & `docs/PHASE2_EVIDENCE.md`: measured verification output and unresolved limitations.

## Prerequisites and running locally

Requires Node.js `>= 22` and npm. No external PostgreSQL or blockchain node is needed for local verification (`PGlite`, `embedded-postgres`, and `@nomicfoundation/edr` run locally).

```bash
npm install
npm run build:contracts         # optional: recompiles contracts/MockUSDC.sol via solc 0.8.39
npm run typecheck               # strict TypeScript check across packages, services, tests, and scripts
npm test                        # runs all 34 tests across PGlite (22) and real PostgreSQL 16 (12)
npm run test:pglite             # runs PGlite integration + Phase 2 E2E suites only
npm run test:postgres           # runs real PostgreSQL 16 suites (DATABASE_URL or embedded-postgres)
npm run evidence:phase1         # runs Phase 1 fixture evaluation on PGlite
npm run evidence:phase1:postgres # runs Phase 1 fixture evaluation on real PostgreSQL 16
npm run evidence:phase2         # runs Phase 2 HTTP API + Worker E2E evaluation on PGlite
npm run evidence:phase2:postgres # runs Phase 2 HTTP API + Worker E2E evaluation on real PostgreSQL 16
```

To target an external PostgreSQL instance (as in CI), set `DATABASE_URL` before running `npm run test:postgres`, `npm run evidence:phase1:postgres`, or `npm run evidence:phase2:postgres`.

## Commercial hypothesis

Platform subscription plus metered reconciled payments or connected wallets. Start by selling operational software to existing stablecoin users; validate integration and support costs.

Pricing, customer demand and production readiness are unvalidated.

## License

No open-source license has been selected. Adding one is a separate owner decision; repository visibility does not itself grant a license.
