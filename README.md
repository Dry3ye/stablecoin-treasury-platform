# Stablecoin Treasury and Settlement Platform

Reliable payment orchestration, transaction reconciliation and treasury visibility for supported stablecoin networks.

> Status: design foundation, version 0.1, 25 November 2026. This repository contains planning documents only. No application, contracts, integrations or deployment are implemented yet. Proposed choices and targets require validation.

## Product purpose

Blockchain transaction submission does not by itself provide business payment correctness. Teams need clear payment states, ledger integrity, approval controls and reconciliation after uncertain network outcomes.

## Intended customer

Fintechs, marketplaces and finance teams already operating stablecoin payment workflows.

## First commercial scope

A non-custodial payment orchestration and reconciliation service for one EVM test network and one explicitly configured test token, followed by one customer-approved production integration.

## Planned capabilities

- Tenant-scoped wallet registry and exact chain/token allowlist.
- Payment intents, independent approvals and spending policies.
- External signer adapter with persisted transaction identity and nonce coordination.
- Chain indexer with checkpointing, reorg handling and confirmation policies.
- Double-entry ledger, transaction matching and unexplained-difference queue.
- Signed webhooks, replay-safe delivery and accounting exports.

## Proposed implementation

Proposed: TypeScript services with a maintained EVM client library, React UI, PostgreSQL and object storage for reconciliation evidence. Local chain simulation precedes testnet integration. Provider and custody choices remain explicit architecture decisions.

These are initial design proposals, not installed dependencies or compatibility claims. Select and pin versions during implementation and record significant changes as architecture decisions.

## Documentation

- [Design brief](docs/DESIGN_BRIEF.md): product scope, architecture, domain model, invariants, evaluation, delivery phases and open decisions.

## Repository contents

- `README.md`: project overview and entry point.
- `docs/DESIGN_BRIEF.md`: expandable engineering and product brief.
- `.gitignore`: excludes credentials, build output and local runtime files.

Future application directories are proposed in the design brief; they do not exist yet. There is no runnable setup command at this stage.

## First implementation task

Implement asset-safe integer amounts, balanced journals and the payment state machine; exercise duplicate submission and broadcast-timeout recovery on a local chain.

## Commercial hypothesis

Platform subscription plus metered reconciled payments or connected wallets. Start by selling operational software to existing stablecoin users; validate integration and support costs.

Pricing, customer demand and production readiness are unvalidated. The initial deliverable is a narrow, measurable vertical slice.

## Development approach

1. Resolve the first-scope decisions in the design brief.
2. Define deterministic contracts and independent acceptance fixtures.
3. Implement the smallest complete workflow with simulated integrations.
4. Add real integrations, recovery behaviour and measured evaluations.
5. Review pilot evidence before expanding scope.

## License

No open-source license has been selected. Adding one is a separate owner decision; repository visibility does not itself grant a license.
