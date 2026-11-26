# ADR 0002: External Signer Boundary and Nonce Ownership

- **Status**: Accepted (Phase 1)
- **Date**: 2026-11-26
- **Owner**: Platform Engineering (Phase 1 foundation)
- **Relates to**: `docs/DESIGN_BRIEF.md` §5, §8, §14

## Context

`docs/DESIGN_BRIEF.md` §14 asks who owns nonce management and recovery responsibilities, and §8 mandates:
- Signer sits outside the core application trust boundary.
- Signed transaction identity is persisted before broadcasting; uncertain broadcasts are reconciled before replacement.
- Nonce ownership is coordinated per signer and chain, with replacement transactions linked to one `PaymentIntent`.

## Decision

1. **Platform-coordinated nonce ownership**: `NonceCoordinator` (`packages/treasury/src/signer/nonce-coordinator.ts`) owns per-`(signer_address, chain_id)` nonce allocation inside PostgreSQL (`signer_nonces` + `nonce_leases`) using `SELECT ... FOR UPDATE` locks and partial unique indexes (`ux_nonce_leases_one_active_per_intent`, `ux_nonce_leases_active_confirmed_nonce`).
2. **External signer adapter**: `ExternalSignerAdapter` (`packages/contracts/src/adapters.ts`) receives only unsigned transaction payloads (`to`, `data`, `value`, `nonce`, `gasLimit`, EIP-1559 fee bounds, `approvalPayloadDigest`) and returns signed raw transaction bytes and `txHash`. `LocalTestExternalSigner` (`viem 2.58.7`) implements this boundary for Phase 1 local tests without storing private keys in PostgreSQL or domain records.
3. **Pre-broadcast durability & recovery**: `PaymentBroadcaster` persists `signing_requests` and `broadcast_attempts` (`status = 'persisted_before_broadcast'`) in a committed PostgreSQL transaction *before* invoking `EvmRpcAdapter.sendRawTransaction`. On `BroadcastTimeoutError` or uncertain RPC failure, intent transitions to `unknown`, blocking blind retries until `BroadcastRecoveryService` checks on-chain receipt/mempool/nonce.

## Consequences

- Concurrent duplicate submissions on one `PaymentIntent` serialize on DB locks and atomic `persisted_before_broadcast -> broadcasting` claim, yielding at most 1 signing call, 1 nonce lease, and 1 broadcast.
- Fee-bumped replacements reuse the existing active `nonce_lease` tied to the single `PaymentIntent`.
- Production KMS/MPC/HSM adapters (Fireblocks, Turnkey, AWS KMS, Safe) will implement `ExternalSignerAdapter` in Phase 2/3 without changing core orchestration or nonce tables.

## Rejected Alternatives

- **Signer-managed nonces**: Rejected for Phase 1 because external providers that independently assign nonces complicate pre-broadcast correlation, replacement tracking, and serialized multi-intent submission across workers.
- **Broadcasting before DB persistence**: Rejected because a crash or timeout right after `sendRawTransaction` loses the `txHash` needed to distinguish accepted vs dropped broadcasts.
