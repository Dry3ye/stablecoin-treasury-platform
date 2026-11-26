import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import edr, { type Provider } from '@nomicfoundation/edr';
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  parseAbi,
  type Abi,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  normalizeEvmAddress,
  normalizeTxHash,
  type EvmAddress,
  type TxHash,
} from '@stp/contracts';

export const ERC20_TRANSFER_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function mint(address to, uint256 amount)',
]);

export interface CompiledContractArtifact {
  readonly contractName: string;
  readonly compilerVersion: string;
  readonly sourceSha256: string;
  readonly abi: Abi;
  readonly bytecode: Hex;
}

function loadMockUsdcArtifact(): CompiledContractArtifact {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(dir, 'contracts/artifacts/MockUSDC.json');
    if (existsSync(candidate)) {
      return JSON.parse(readFileSync(candidate, 'utf8')) as CompiledContractArtifact;
    }
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    'Could not locate contracts/artifacts/MockUSDC.json. Run `npm run build:contracts` first.',
  );
}

let sharedContextPromise: Promise<edr.EdrContext> | null = null;

async function getSharedEdrContext(): Promise<edr.EdrContext> {
  if (!sharedContextPromise) {
    sharedContextPromise = (async () => {
      const ctx = new edr.EdrContext();
      await ctx.registerProviderFactory(edr.L1_CHAIN_TYPE, edr.l1ProviderFactory());
      return ctx;
    })();
  }
  return sharedContextPromise;
}

export interface JsonRpcResponse<T = unknown> {
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export interface LocalEvmChainOptions {
  readonly chainId?: number;
  readonly autoMine?: boolean;
  readonly fundedAccounts?: ReadonlyArray<{ readonly address: string; readonly balanceWei: bigint }>;
}

/**
 * In-process local EVM blockchain backed by @nomicfoundation/edr (REVM).
 * Exercises real EIP-1559 signatures, real EVM gas & nonces, real Solidity ERC-20 bytecode,
 * mempool queuing, block confirmations, and snapshot/revert reorg simulation.
 */
export class LocalEvmChain {
  public readonly chainId: number;
  private nextRpcId = 1;

  private constructor(
    private readonly provider: Provider,
    chainId: number,
  ) {
    this.chainId = chainId;
  }

  public static async start(options: LocalEvmChainOptions = {}): Promise<LocalEvmChain> {
    const chainId = options.chainId ?? 31337;
    const autoMine = options.autoMine ?? true;
    const ctx = await getSharedEdrContext();

    const provider = await ctx.createProvider(
      edr.L1_CHAIN_TYPE,
      {
        allowBlocksWithSameTimestamp: true,
        allowUnlimitedContractSize: false,
        bailOnCallFailure: false,
        bailOnTransactionFailure: false,
        chainId: BigInt(chainId),
        coinbase: Buffer.alloc(20, 1),
        genesisState: edr.l1GenesisState(edr.L1Hardfork.Cancun),
        hardfork: edr.l1HardforkToString(edr.L1Hardfork.Cancun),
        initialBaseFeePerGas: 1_000_000_000n,
        minGasPrice: 0n,
        mining: {
          autoMine,
          memPool: { order: edr.MineOrdering.Fifo },
        },
        network: {
          genesisBlockGasLimit: 30_000_000n,
        },
        networkId: BigInt(chainId),
        observability: {},
        ownedAccounts: [],
        precompileOverrides: [],
      },
      {
        enable: false,
        decodeConsoleLogInputsCallback: () => [],
        printLineCallback: () => {},
      },
      {
        subscriptionCallback: () => {},
      },
      new edr.ContractDecoder(),
    );

    const chain = new LocalEvmChain(provider, chainId);

    for (const acc of options.fundedAccounts ?? []) {
      await chain.fundEth(acc.address, acc.balanceWei);
    }

    return chain;
  }

  public async rpc<T = unknown>(method: string, params: readonly unknown[] = []): Promise<T> {
    const id = this.nextRpcId++;
    const response = await this.provider.handleRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: [...params],
      }),
    );
    const parsed = (
      typeof response.data === 'string' ? JSON.parse(response.data) : response.data
    ) as JsonRpcResponse<T>;
    if (parsed.error) {
      const err = new Error(`JSON-RPC error (${parsed.error.code}): ${parsed.error.message}`);
      (err as Error & { rpcCode?: number }).rpcCode = parsed.error.code;
      throw err;
    }
    return parsed.result as T;
  }

  public async handleRawJsonRpc(requestBody: string): Promise<string> {
    const response = await this.provider.handleRequest(requestBody);
    return typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
  }

  public async fundEth(address: string, balanceWei: bigint): Promise<void> {
    const normalized = getAddress(address);
    await this.rpc('hardhat_setBalance', [normalized, `0x${balanceWei.toString(16)}`]);
  }

  public async setAutoMine(enabled: boolean): Promise<void> {
    await this.rpc('evm_setAutomine', [enabled]);
  }

  public async mineBlocks(count = 1): Promise<void> {
    await this.rpc('hardhat_mine', [`0x${count.toString(16)}`]);
  }

  public async snapshot(): Promise<string> {
    return this.rpc<string>('evm_snapshot');
  }

  public async revert(snapshotId: string): Promise<boolean> {
    return this.rpc<boolean>('evm_revert', [snapshotId]);
  }

  public async getBlockNumber(): Promise<bigint> {
    const hex = await this.rpc<string>('eth_blockNumber');
    return BigInt(hex);
  }

  public async deployMockUsdc(params: {
    deployerPrivateKey: Hex;
    initialHolder: string;
    initialSupply: bigint;
  }): Promise<{ tokenAddress: EvmAddress; txHash: TxHash }> {
    const artifact = loadMockUsdcArtifact();
    const deployer = privateKeyToAccount(params.deployerPrivateKey);
    const nonceHex = await this.rpc<string>('eth_getTransactionCount', [deployer.address, 'pending']);
    const nonce = Number(BigInt(nonceHex));

    const data = encodeDeployData({
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      args: [getAddress(params.initialHolder), params.initialSupply],
    });

    const signed = await deployer.signTransaction({
      type: 'eip1559',
      chainId: this.chainId,
      nonce,
      value: 0n,
      data,
      gas: 2_500_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });

    const txHash = normalizeTxHash(await this.rpc<string>('eth_sendRawTransaction', [signed]));
    const wasAutoMine = await this.rpc<boolean>('hardhat_getAutomine');
    if (!wasAutoMine) {
      await this.mineBlocks(1);
    }

    const tokenAddress = normalizeEvmAddress(
      getContractAddress({
        from: deployer.address,
        nonce: BigInt(nonce),
      }),
    );

    const receipt = await this.rpc<{ status?: string } | null>('eth_getTransactionReceipt', [txHash]);
    if (!receipt || receipt.status !== '0x1') {
      throw new Error(`MockUSDC deployment failed (txHash=${txHash})`);
    }

    return { tokenAddress, txHash };
  }

  public async mintMockUsdc(params: {
    deployerPrivateKey: Hex;
    tokenAddress: string;
    to: string;
    amount: bigint;
  }): Promise<TxHash> {
    const deployer = privateKeyToAccount(params.deployerPrivateKey);
    const nonceHex = await this.rpc<string>('eth_getTransactionCount', [deployer.address, 'pending']);
    const nonce = Number(BigInt(nonceHex));
    const data = encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: 'mint',
      args: [getAddress(params.to), params.amount],
    });

    const signed = await deployer.signTransaction({
      type: 'eip1559',
      chainId: this.chainId,
      nonce,
      to: getAddress(params.tokenAddress),
      value: 0n,
      data,
      gas: 250_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });

    const txHash = normalizeTxHash(await this.rpc<string>('eth_sendRawTransaction', [signed]));
    const wasAutoMine = await this.rpc<boolean>('hardhat_getAutomine');
    if (!wasAutoMine) {
      await this.mineBlocks(1);
    }
    return txHash;
  }
}
