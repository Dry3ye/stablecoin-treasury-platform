# Stablecoin Treasury and Settlement Platform

Reliable payment orchestration, transaction reconciliation and treasury visibility for supported stablecoin networks.

> Status: Phase 1 foundation implemented (26 November 2026) on a local simulated EVM (`chainId: 31337`) and embedded PostgreSQL (`PGlite`). HTTP API, background workers, dashboard UI, webhooks, accounting exports, external KMS/MPC signing, and live testnet/production integrations are **not implemented yet**. Do not use this local prototype with real funds.

## Product purpose

Blockchain transaction submission does not by itself provide business payment correctness. Teams need clear payment states, ledger integrity, approval controls and reconciliation after uncertain network outcomes.

## Intended customer

Fintechs, marketplaces and finance teams already operating stablecoin payment workflows.

## First commercial scope

A non-custodial payment orchestration and reconciliation service for one EVM test network and one explicitly configured test token, followed by one customer-approved production integration.

## What runs right now (Phase 1 foundation)

Implemented and verified locally per `docs/DESIGN_BRIEF.md` §11 (Phase 1) and §15:

- **Asset-safe integer amounts & asset identity** (`packages/contracts/src/assets.ts`): `uint256`-safe `bigint` base-unit validation, exact decimal string formatting/parsing, and composite `(chainId, tokenAddress)` asset identity (symbols never establish identity).
- **Double-entry append-only ledger** (`packages/treasury/src/ledger/`): per-asset balanced journal postings (`debits === credits`), distinct `provisional` vs `finalized` balances, compensating reversal entries, and PostgreSQL immutability + deferred commit-time balance triggers (`001_phase1_foundation.sql`).
- **Payment intent state machine & approval binding** (`packages/treasury/src/payments/`): idempotent intent creation with request digest verification, independent approver enforcement, SHA-256 approval payload digest binding that invalidates approvals on mutation, expiry transitions, optimistic `version` locking, and transactional outbox events.
- **External signer boundary & nonce coordination** (`packages/treasury/src/signer/`): `ExternalSignerAdapter` interface keeping private keys outside core domain state (`LocalTestExternalSigner`), plus PostgreSQL `FOR UPDATE` nonce leases per `(signer_address, chain_id)` linked to one `PaymentIntent`.
- **Pre-broadcast durability, duplicate protection & timeout recovery** (`packages/treasury/src/chain/`): persists signed `tx_hash`, `signed_raw_tx`, and `nonce` before calling `eth_sendRawTransaction`; blocks concurrent duplicate broadcasts via atomic claim; transitions timeouts to `unknown`; reconciles via on-chain receipt/mempool/nonce on local REVM (`@nomicfoundation/edr`) running compiled `contracts/MockUSDC.sol`.

## Planned capabilities (not yet implemented)

Scheduled for Phases 2–4 in `docs/DESIGN_BRIEF.md`:

- Authenticated REST API (`services/api/`) and React operator UI (`apps/web/`).
- Durable background workers (`services/worker/`) and continuous checkpointing block indexer.
- Unmatched/wrong-token inbound reconciliation queue.
- Signed outbound webhooks and accounting exports.
- Live testnet external signer integration, operational drills, and independent security review.

## Repository contents

- `contracts/`: `MockUSDC.sol` (6-decimal local test ERC-20) and compiled artifact under `contracts/artifacts/MockUSDC.json`.
- `packages/contracts/`: shared Zod schemas, domain error types, asset/amount primitives, canonical digests, state machine rules, and adapter interfaces.
- `packages/treasury/`: PostgreSQL schema/migrations (`PGlite` and `pg`), ledger service, payment intent service, nonce coordinator, local external signer, local EVM harness, broadcaster, and broadcast-timeout recovery service.
- `tests/fixtures/`: versioned synthetic evaluation fixtures (`phase1-scenarios.v1.json`).
- `tests/integration/`: Vitest integration suites covering ledger/DB invariants, state machine/approvals, and local EVM duplicate-submission/timeout/reorg recovery.
- `scripts/`: `compile-contracts.ts` (`solc 0.8.39`) and `run-phase1-evidence.ts` (reproducible Phase 1 fixture evaluation report).
- `docs/DESIGN_BRIEF.md`: product scope, architecture, domain model, invariants, evaluation, delivery phases and open decisions.
- `docs/decisions/`: numbered architecture decisions (`0001`–`0005`).
- `docs/PHASE1_EVIDENCE.md`: measured Phase 1 verification output and deferred scope.

## Prerequisites and running locally

Requires Node.js `>= 22` and npm. No external PostgreSQL or blockchain node is needed for local verification (`PGlite` and `@nomicfoundation/edr` run in-process).

```bash
npm install
npm run build:contracts   # optional: recompiles contracts/MockUSDC.sol via solc 0.8.39
npm run typecheck         # strict TypeScript check across workspaces, tests, and scripts
npm test                  # runs all 14 integration tests across 3 suites
npm run evidence:phase1   # runs versioned fixture suite and outputs structured JSON report
```

To target an external PostgreSQL instance instead of `PGlite`, construct `PgDatabaseClient(process.env.DATABASE_URL)` from `@stp/treasury` and run `runMigrations(db)` (no HTTP server or CLI daemon uses `DATABASE_URL` yet).

## Commercial hypothesis

Platform subscription plus metered reconciled payments or connected wallets. Start by selling operational software to existing stablecoin users; validate integration and support costs.

Pricing, customer demand and production readiness are unvalidated.

## License

No open-source license has been selected. Adding one is a separate owner decision; repository visibility does not itself grant a license.
