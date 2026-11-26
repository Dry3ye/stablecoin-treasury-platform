# ADR 0005: Local EVM Simulation Runtime and Dependency Pinning

- **Status**: Accepted (Phase 1)
- **Date**: 2026-11-26
- **Owner**: Platform Engineering (Phase 1 foundation)
- **Relates to**: `docs/DESIGN_BRIEF.md` §5, §9, §11

## Context

Phase 1 requires exercising real signed EVM transactions, ERC-20 transfers, reverts, manual block mining, confirmation counting, duplicate submission, and broadcast-timeout recovery locally and deterministically.

## Decision

Selected and pinned the following Phase 1 dependencies:
- **EVM simulation**: `@nomicfoundation/edr 0.26.0` (in-process Rust/REVM JSON-RPC node supporting Cancun hardfork, manual/auto mining, `hardhat_mine`, `evm_snapshot`/`evm_revert`).
- **EVM client & ABI codec**: `viem 2.58.7` (EIP-1559 transaction signing, `keccak256`, ABI encoding/decoding, `Transfer` log decoding).
- **Solidity compiler**: `solc 0.8.39` (compiling `contracts/MockUSDC.sol` into `contracts/artifacts/MockUSDC.json`).
- **Runtime / schemas / test**: `typescript 5.9.3`, `zod 3.25.76`, `vitest 3.2.7`, `tsx 4.23.15`, `@electric-sql/pglite 0.6.0`, `pg 8.23.1`, `@types/node 22.20.7`.
- **Fault injection**: `FaultInjectableRpcAdapter` wraps `EdrEvmRpcAdapter` to simulate deterministic `timeout_after_accept`, `timeout_before_accept`, and gateway errors without altering the underlying EVM state machine.

## Consequences

- Full integration test suite runs in ~25 seconds in-process with zero external binaries or network flakiness.
- Snapshot/revert enables testing provisional inclusion followed by chain reorg compensation.

## Rejected Alternatives

- **`ganache 7.9.2`**: Rejected due to legacy native dependencies (`leveldown`, `secp256k1`) and unmaintained Node 22 compatibility.
- **Stubbed JS mock RPC**: Rejected because mocked receipts do not validate real EIP-1559 signatures, nonces, gas consumption, or Solidity ERC-20 execution reverts.
