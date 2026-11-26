import type { ChainId, EvmAddress, HexBytes, TxHash } from './assets.js';

export interface SignTransactionRequest {
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly signerKeyId: string;
  readonly signerAddress: EvmAddress;
  readonly chainId: ChainId;
  readonly to: EvmAddress;
  readonly data: HexBytes;
  readonly value: bigint;
  readonly nonce: bigint;
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly approvalPayloadDigest: string;
}

export interface SignTransactionResult {
  readonly signerKeyId: string;
  readonly signerAddress: EvmAddress;
  readonly chainId: ChainId;
  readonly nonce: bigint;
  readonly transactionHash: TxHash;
  readonly signedRawTransaction: HexBytes;
  readonly signedAt: string;
}

/**
 * External signer trust boundary:
 * The core platform coordinates nonces and builds unsigned payloads,
 * while the external signer signs without exposing private keys into domain storage/services.
 */
export interface ExternalSignerAdapter {
  getSignerAddress(signerKeyId: string): Promise<EvmAddress>;
  signTransaction(request: SignTransactionRequest): Promise<SignTransactionResult>;
}

export interface OnChainTransaction {
  readonly hash: TxHash;
  readonly from: EvmAddress;
  readonly to: EvmAddress | null;
  readonly nonce: bigint;
  readonly blockNumber: bigint | null;
  readonly blockHash: TxHash | null;
}

export interface OnChainReceipt {
  readonly transactionHash: TxHash;
  readonly blockNumber: bigint;
  readonly blockHash: TxHash;
  readonly status: 'success' | 'reverted';
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  readonly logs: ReadonlyArray<{
    readonly address: EvmAddress;
    readonly topics: ReadonlyArray<HexBytes>;
    readonly data: HexBytes;
  }>;
}

export interface EvmRpcAdapter {
  getChainId(): Promise<ChainId>;
  getBlockNumber(): Promise<bigint>;
  getTransactionCount(address: EvmAddress, blockTag?: 'latest' | 'pending'): Promise<bigint>;
  getFeeData(): Promise<{ readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint }>;
  estimateGas(tx: {
    readonly from: EvmAddress;
    readonly to: EvmAddress;
    readonly data: HexBytes;
    readonly value: bigint;
  }): Promise<bigint>;
  sendRawTransaction(signedRawTx: HexBytes): Promise<TxHash>;
  getTransactionByHash(txHash: TxHash): Promise<OnChainTransaction | null>;
  getTransactionReceipt(txHash: TxHash): Promise<OnChainReceipt | null>;
  readErc20Balance(tokenAddress: EvmAddress, account: EvmAddress): Promise<bigint>;
}
