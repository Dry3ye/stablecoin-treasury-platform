import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  type Hex,
} from 'viem';
import {
  BroadcastTimeoutError,
  ExternalRpcError,
  normalizeEvmAddress,
  normalizeHexBytes,
  normalizeTxHash,
  parseChainId,
  type ChainId,
  type EvmAddress,
  type EvmRpcAdapter,
  type HexBytes,
  type OnChainReceipt,
  type OnChainTransaction,
  type TxHash,
} from '@stp/contracts';
import { ERC20_TRANSFER_ABI, type LocalEvmChain } from './local-evm-chain.js';

interface RawRpcTx {
  hash: string;
  from: string;
  to: string | null;
  nonce: string;
  blockNumber: string | null;
  blockHash: string | null;
}

interface RawRpcReceipt {
  transactionHash: string;
  blockNumber: string;
  blockHash: string;
  status: string;
  gasUsed: string;
  effectiveGasPrice?: string;
  logs: Array<{
    address: string;
    topics: string[];
    data: string;
  }>;
}

export class JsonRpcEvmAdapter implements EvmRpcAdapter {
  constructor(
    private readonly invokeRpc: <T = unknown>(method: string, params?: readonly unknown[]) => Promise<T>,
  ) {}

  public async getChainId(): Promise<ChainId> {
    const hex = await this.invokeRpc<string>('eth_chainId');
    return parseChainId(Number(BigInt(hex)));
  }

  public async getBlockNumber(): Promise<bigint> {
    const hex = await this.invokeRpc<string>('eth_blockNumber');
    return BigInt(hex);
  }

  public async getTransactionCount(
    address: EvmAddress,
    blockTag: 'latest' | 'pending' = 'pending',
  ): Promise<bigint> {
    const hex = await this.invokeRpc<string>('eth_getTransactionCount', [getAddress(address), blockTag]);
    return BigInt(hex);
  }

  public async getFeeData(): Promise<{ readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint }> {
    const block = await this.invokeRpc<{ baseFeePerGas?: string }>('eth_getBlockByNumber', ['latest', false]);
    const baseFee = block.baseFeePerGas ? BigInt(block.baseFeePerGas) : 1_000_000_000n;
    const priorityFee = 1_000_000_000n;
    return {
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas: baseFee * 2n + priorityFee,
    };
  }

  public async estimateGas(tx: {
    readonly from: EvmAddress;
    readonly to: EvmAddress;
    readonly data: HexBytes;
    readonly value: bigint;
  }): Promise<bigint> {
    const hex = await this.invokeRpc<string>('eth_estimateGas', [
      {
        from: getAddress(tx.from),
        to: getAddress(tx.to),
        data: tx.data,
        value: `0x${tx.value.toString(16)}`,
      },
    ]);
    return BigInt(hex);
  }

  public async sendRawTransaction(signedRawTx: HexBytes): Promise<TxHash> {
    try {
      const hash = await this.invokeRpc<string>('eth_sendRawTransaction', [signedRawTx]);
      return normalizeTxHash(hash);
    } catch (err) {
      if (err instanceof BroadcastTimeoutError || err instanceof ExternalRpcError) {
        throw err;
      }
      throw new ExternalRpcError(
        `eth_sendRawTransaction failed: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: false, cause: err },
      );
    }
  }

  public async getTransactionByHash(txHash: TxHash): Promise<OnChainTransaction | null> {
    const raw = await this.invokeRpc<RawRpcTx | null>('eth_getTransactionByHash', [txHash]);
    if (!raw) {
      return null;
    }
    return {
      hash: normalizeTxHash(raw.hash),
      from: normalizeEvmAddress(raw.from),
      to: raw.to ? normalizeEvmAddress(raw.to) : null,
      nonce: BigInt(raw.nonce),
      blockNumber: raw.blockNumber !== null ? BigInt(raw.blockNumber) : null,
      blockHash: raw.blockHash !== null ? normalizeTxHash(raw.blockHash) : null,
    };
  }

  public async getTransactionReceipt(txHash: TxHash): Promise<OnChainReceipt | null> {
    const raw = await this.invokeRpc<RawRpcReceipt | null>('eth_getTransactionReceipt', [txHash]);
    if (!raw) {
      return null;
    }
    return {
      transactionHash: normalizeTxHash(raw.transactionHash),
      blockNumber: BigInt(raw.blockNumber),
      blockHash: normalizeTxHash(raw.blockHash),
      status: raw.status === '0x1' ? 'success' : 'reverted',
      gasUsed: BigInt(raw.gasUsed),
      effectiveGasPrice: raw.effectiveGasPrice ? BigInt(raw.effectiveGasPrice) : 0n,
      logs: raw.logs.map((log) => ({
        address: normalizeEvmAddress(log.address),
        topics: log.topics.map(normalizeHexBytes),
        data: normalizeHexBytes(log.data),
      })),
    };
  }

  public async readErc20Balance(tokenAddress: EvmAddress, account: EvmAddress): Promise<bigint> {
    const data = encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: 'balanceOf',
      args: [getAddress(account)],
    });
    const resultHex = await this.invokeRpc<Hex>('eth_call', [
      {
        to: getAddress(tokenAddress),
        data,
      },
      'latest',
    ]);
    return decodeFunctionResult({
      abi: ERC20_TRANSFER_ABI,
      functionName: 'balanceOf',
      data: resultHex,
    });
  }
}

export class EdrEvmRpcAdapter extends JsonRpcEvmAdapter {
  constructor(chain: LocalEvmChain) {
    super((method, params = []) => chain.rpc(method, params));
  }
}

export class HttpJsonRpcEvmAdapter extends JsonRpcEvmAdapter {
  constructor(rpcUrl: string) {
    let nextId = 1;
    super(async <T = unknown>(method: string, params: readonly unknown[] = []): Promise<T> => {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: nextId++,
          method,
          params: [...params],
        }),
      });
      if (!response.ok) {
        throw new ExternalRpcError(`JSON-RPC HTTP ${response.status} from ${rpcUrl}`, {
          retryable: response.status >= 500,
        });
      }
      const parsed = (await response.json()) as {
        result?: T;
        error?: { code: number; message: string };
      };
      if (parsed.error) {
        throw new ExternalRpcError(
          `JSON-RPC error (${parsed.error.code}): ${parsed.error.message}`,
          { retryable: false },
        );
      }
      return parsed.result as T;
    });
  }
}

export type SendRawTxFaultMode =
  | 'normal'
  | 'timeout_after_accept'
  | 'timeout_before_accept'
  | 'rpc_error_before_accept';

/**
 * Deterministic RPC wrapper for fault injection in integration & recovery tests.
 */
export class FaultInjectableRpcAdapter implements EvmRpcAdapter {
  private faultQueue: SendRawTxFaultMode[] = [];
  public sendRawTxAttempts = 0;

  constructor(private readonly inner: EvmRpcAdapter) {}

  public enqueueSendFault(mode: SendRawTxFaultMode): void {
    this.faultQueue.push(mode);
  }

  public clearFaults(): void {
    this.faultQueue = [];
  }

  public getChainId(): Promise<ChainId> {
    return this.inner.getChainId();
  }

  public getBlockNumber(): Promise<bigint> {
    return this.inner.getBlockNumber();
  }

  public getTransactionCount(address: EvmAddress, blockTag?: 'latest' | 'pending'): Promise<bigint> {
    return this.inner.getTransactionCount(address, blockTag);
  }

  public getFeeData(): Promise<{ readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint }> {
    return this.inner.getFeeData();
  }

  public estimateGas(tx: {
    readonly from: EvmAddress;
    readonly to: EvmAddress;
    readonly data: HexBytes;
    readonly value: bigint;
  }): Promise<bigint> {
    return this.inner.estimateGas(tx);
  }

  public async sendRawTransaction(signedRawTx: HexBytes): Promise<TxHash> {
    this.sendRawTxAttempts += 1;
    const mode = this.faultQueue.shift() ?? 'normal';

    if (mode === 'timeout_before_accept') {
      throw new BroadcastTimeoutError(
        'Simulated network timeout before RPC node received transaction',
        { faultMode: mode },
      );
    }

    if (mode === 'rpc_error_before_accept') {
      throw new ExternalRpcError('Simulated 503 RPC gateway unavailable', {
        retryable: true,
        details: { faultMode: mode },
      });
    }

    if (mode === 'timeout_after_accept') {
      const acceptedHash = await this.inner.sendRawTransaction(signedRawTx);
      throw new BroadcastTimeoutError(
        `Simulated RPC gateway timeout AFTER node accepted transaction ${acceptedHash}`,
        { faultMode: mode, acceptedHash },
      );
    }

    return this.inner.sendRawTransaction(signedRawTx);
  }

  public getTransactionByHash(txHash: TxHash): Promise<OnChainTransaction | null> {
    return this.inner.getTransactionByHash(txHash);
  }

  public getTransactionReceipt(txHash: TxHash): Promise<OnChainReceipt | null> {
    return this.inner.getTransactionReceipt(txHash);
  }

  public readErc20Balance(tokenAddress: EvmAddress, account: EvmAddress): Promise<bigint> {
    return this.inner.readErc20Balance(tokenAddress, account);
  }
}
