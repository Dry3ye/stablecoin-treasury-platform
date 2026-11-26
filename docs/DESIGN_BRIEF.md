# Design brief: Stablecoin Treasury and Settlement Platform

Version: 0.1  
Date: 25 November 2026  
Status: proposal; no implementation exists.  
Repository: `stablecoin-treasury-platform`

## 1. Problem and outcome

Blockchain transaction submission does not by itself provide business payment correctness. Teams need clear payment states, ledger integrity, approval controls and reconciliation after uncertain network outcomes.

Desired outcome: Reliable payment orchestration, transaction reconciliation and treasury visibility for supported stablecoin networks.

## 2. Customer and commercial hypothesis

Fintechs, marketplaces and finance teams already operating stablecoin payment workflows.

Platform subscription plus metered reconciled payments or connected wallets. Start by selling operational software to existing stablecoin users; validate integration and support costs.

Before a paid pilot, interview prospective buyers, inspect their current workflow, establish a baseline and agree on measurable success criteria. Demand and willingness to pay are hypotheses, not established facts.

## 3. MVP boundary

A non-custodial payment orchestration and reconciliation service for one EVM test network and one explicitly configured test token, followed by one customer-approved production integration.

### In scope

- Tenant-scoped wallet registry and exact chain/token allowlist.
- Payment intents, independent approvals and spending policies.
- External signer adapter with persisted transaction identity and nonce coordination.
- Chain indexer with checkpointing, reorg handling and confirmation policies.
- Double-entry ledger, transaction matching and unexplained-difference queue.
- Signed webhooks, replay-safe delivery and accounting exports.

### Out of scope

Holding customer private keys, issuing a stablecoin, providing yield, cross-chain bridging, automatic FX trading, or claiming a testnet prototype is ready to move customer funds.

## 4. Primary user journey

A finance operator creates a payment intent with chain, token, recipient and amount. An independent approver approves its exact payload. An external signing provider or customer wallet signs it. The service records broadcast attempts, tracks confirmations and finality, posts ledger events and reconciles chain evidence against the payment intent.

The interface must expose current status, evidence, unresolved exceptions and the next available action. Implementation details belong in operator views unless they affect a user decision.

## 5. Architecture proposal

API/dashboard; payment policy and approval service; external signing adapter; transaction broadcaster; indexer; append-only ledger; reconciler; webhook outbox; PostgreSQL. The signer is outside the application trust boundary; the indexer treats RPC data as fallible.

### Technology direction

Proposed: TypeScript services with a maintained EVM client library, React UI, PostgreSQL and object storage for reconciliation evidence. Local chain simulation precedes testnet integration. Provider and custody choices remain explicit architecture decisions.

Start as a modular application with separately isolated workers where required. Keep third-party providers behind typed interfaces. Avoid premature microservices. Record selected dependency versions, deployment assumptions and rejected alternatives when implementation starts.

### Suggested future repository layout

- `apps/web/`: user and administration interfaces.
- `services/api/`: authenticated product API and domain coordination.
- `services/worker/`: durable asynchronous execution and recovery.
- `packages/contracts/`: shared schemas and integration contracts; blockchain projects should keep Solidity separately under `contracts/`.
- `tests/fixtures/`: synthetic or explicitly permitted evaluation data.
- `tests/integration/`: state transitions, adapter failures and recovery scenarios.
- `docs/decisions/`: numbered architecture decisions.
- `infra/`: deployment definitions after the runtime is chosen.

This is a proposed layout, not a scaffold already present.

## 6. Domain model and lifecycle

Core entities: Wallet, SupportedAsset(chain_id, token_address, decimals), PaymentIntent, Approval, SigningRequest, BroadcastAttempt, ChainTransaction, ChainEvent, LedgerAccount, JournalEntry, ReconciliationCase, WebhookDelivery.

draft → pending_approval → approved → signing → signed → submitted → included → finalized. Alternatives: rejected, expired, failed, unknown and reorged. Included events may become reorged; business settlement requires the configured finality policy.

All persisted business records carry tenant scope, stable IDs, creation timestamps and a version where concurrent updates are possible. Record external IDs separately from internal IDs. Use database constraints for uniqueness and transaction boundaries for state changes. Persist event/outbox records in the same transaction as the associated business transition.

## 7. API and integration contracts

POST /v1/payment-intents; POST /v1/payment-intents/{id}/approve; POST /v1/payment-intents/{id}/submit; GET /v1/payment-intents/{id}; GET /v1/balances; GET /v1/reconciliation-cases. Use scoped keys, request hashes and idempotency keys.

Define request/response schemas and error codes before adapter implementation. Store request digests alongside idempotency keys; reject reuse with different payloads. Bound retries and distinguish safe replay from an unknown external side effect. Sign outbound webhooks and support receiver deduplication and replay windows.

## 8. Correctness and security invariants

- Token identity is chain ID plus contract address; token symbols never establish identity.
- Amounts use integer base units; ledger entries balance per asset and do not mix currencies.
- Approval binds chain, asset, recipient, amount, fee policy and expiry; mutation invalidates it.
- Persist signed transaction identity before broadcasting; an uncertain broadcast is reconciled before replacement.
- Nonce ownership is coordinated per signer and chain; replacement transactions remain linked to one intent.
- Ledger corrections are compensating entries, never destructive edits; provisional and finalized balances are distinct.
- Webhook retries cannot create duplicate customer-side payment intents.

Authenticate people and services separately. Apply role-based access and tenant isolation at every read/write boundary, including artifacts and background jobs. Keep secrets in an approved secret manager, redact logs and define rotation/revocation procedures. Treat uploaded documents, repository content, RPC responses and model output as untrusted at their respective boundaries.

## 9. Data, AI and evaluation strategy

Use local-chain scenarios for success, reverted transfers, wrong tokens, insufficient fees, duplicate requests, dropped transactions, RPC disagreement, replacements and reorganisations. Reconcile every simulated transfer to journal entries. Measure unexplained differences, duplicate settlement count, finality lag and recovery time. Production settlement assumptions must be reviewed per chosen chain and provider.

Use synthetic or explicitly authorized data initially. Version fixtures, evaluator code, prompts and model configuration where applicable. Report denominators, failed cases, latency and cost together; do not publish only a success percentage. Model-based judgments may supplement but cannot replace deterministic domain checks. Blockchain components do not require an AI feature unless a measured use case justifies one.

## 10. Reliability and operations

Assume jobs can be delivered more than once and workers can crash between any two external calls. Persist checkpoints and reconcile uncertain outcomes. Provide bounded retry policies, a dead-letter/exception queue and an operator procedure for manual recovery. Cancellation and timeout behaviour must be specified for each external adapter.

Capture structured logs, correlation IDs, traces, queue age, failure counts, integration latency and per-tenant usage. Never log raw secrets or confidential payloads by default. Add health/readiness endpoints when services exist. Define backup retention, restore procedures and a documented recovery exercise before a pilot.

Performance and availability targets remain open until a representative workload and deployment budget are agreed. Baseline p50/p95 latency, throughput, storage growth and unit cost during the vertical slice; record proposed targets separately from measured results.

## 11. Delivery plan and phase exits

### Phase 1

Foundation: asset/amount types, payment state machine, ledger invariants and local-chain harness.

Exit: demonstrate this phase’s workflow with reproducible evidence and document unresolved failures before proceeding.

### Phase 2

Vertical slice: external test signer and one payment through reconciliation.

Exit: demonstrate this phase’s workflow with reproducible evidence and document unresolved failures before proceeding.

### Phase 3

Integration: approvals, indexer recovery, webhooks, dashboard and supported testnet.

Exit: demonstrate this phase’s workflow with reproducible evidence and document unresolved failures before proceeding.

### Phase 4

Pilot readiness: provider failure drills, independent security review, customer requirements and operational sign-off before real funds.

Exit: demonstrate this phase’s workflow with reproducible evidence and document unresolved failures before proceeding.

## 12. Acceptance scenarios

- A test-token payment passes approval, external signing, submission, finality and balanced ledger posting.
- Two simultaneous requests with the same idempotency key produce one payment intent.
- A simulated timeout after broadcast does not trigger an independent second transfer.
- A reorg removes provisional inclusion and produces auditable compensating accounting where required.
- Wrong-token deposits remain unmatched; reconciliation alerts expose rather than hide the difference.
- Restarting the indexer from its checkpoint produces no duplicate journal postings.

These are planned checks, not passing test results. Each scenario should become an independent integration or system test where practical. Include restart, duplicate-event and authorization cases before a paid pilot.

## 13. Risks and dependencies

Key-provider compromise, token freezes/depegging, provider outages, chain-specific finality, fee volatility and jurisdiction-dependent obligations. Document these dependencies; do not assume non-custodial design removes every obligation.

Maintain a risk register with an owner, mitigation and evidence. Production use depends on the final operating model, provider contracts, deployment controls and independent review appropriate to the system; this brief makes no compliance or production-readiness claim.

## 14. Open decisions

- Which chain, token, finality policy and external signer define the first support contract?
- Who owns nonce management and recovery responsibilities?
- What custody, compliance and customer-onboarding obligations apply to the intended operating model?
- Which accounting exports and settlement service levels are required?

Assign decision owners and dates when the project begins. Capture consequential decisions in `docs/decisions/`; update this brief when scope changes.

## 15. Immediate next task

Implement asset-safe integer amounts, balanced journals and the payment state machine; exercise duplicate submission and broadcast-timeout recovery on a local chain.

Deliver a small reviewable change, fixture-based evidence and a README update describing what actually runs. Do not mark future features as implemented.

## 16. Expansion backlog

- Customer discovery notes and agreed pilot success metrics.
- Detailed component diagrams and trust boundaries.
- Versioned API schemas and example payloads.
- Entity relationships, migrations and retention rules.
- Threat model and integration-specific failure matrix.
- Evaluation report, operating cost model and support assumptions.
- Deployment runbook, incident procedure and recovery evidence.

## 17. Starting references

The following are starting documentation links, not evidence that a particular dependency version has been selected or audited. Verify applicable documentation during implementation.

- https://ethereum.org/developers/docs/
- https://ethereum.org/developers/docs/smart-contracts/security/
