# ADR 0001: Phase 1 Chain, Test Token, and Finality Policy

- **Status**: Accepted (Phase 1)
- **Date**: 2026-11-26
- **Owner**: Platform Engineering (Phase 1 foundation)
- **Relates to**: `docs/DESIGN_BRIEF.md` §3, §8, §14

## Context

`docs/DESIGN_BRIEF.md` §14 asks for the initial chain, token, and finality policy defining the first support contract before implementation begins, while §5 and §11 require local-chain simulation to precede testnet integration.

## Decision

1. **Phase 1 target network**: Local simulated EVM chain (`chainId: 31337`), deferring live testnet selection (e.g., Base Sepolia or Ethereum Sepolia) until Phase 3 integration.
2. **Test token**: Self-contained 6-decimal ERC-20 `MockUSDC` (`contracts/MockUSDC.sol`, compiled with `solc 0.8.39`) for local simulation only.
3. **Token identity**: Enforced everywhere by composite `(chainId, tokenAddress)` (`AssetKey = "${chainId}:${tokenAddress}"`), never by symbol string (`MUSDC` / `USDC`).
4. **Finality policy**: Configurable integer `finality_confirmations` per `supported_assets` row (`3` blocks in Phase 1 local evaluation fixtures; provisional ledger entries posted upon inclusion `< finality_confirmations`, promoted/reversed into finalized entries at `>= finality_confirmations`).

## Consequences

- Phase 1 exercises real Solidity ERC-20 bytecode, `Transfer` event logs, reverts, gas accounting, and confirmation depth without external testnet RPC flakiness or faucet dependencies.
- Live testnet and production chains remain unconfigured and explicitly unsupported until Phase 3/4 exits.

## Rejected Alternatives

- **Binding directly to Base Sepolia / Ethereum Sepolia in Phase 1**: Rejected because external RPC rate limits, faucet instability, and inability to deterministically simulate broadcast timeouts or chain reorgs slow down foundation verification.
- **Hardcoding 18-decimal native ETH or symbol-keyed balances**: Rejected because stablecoin treasury tokens typically use 6 decimals (`USDC`/`USDT`) and §8 strictly prohibits symbol-based token identity.
