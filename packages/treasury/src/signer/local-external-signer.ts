import { getAddress, keccak256, type Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import {
  SignerBoundaryError,
  normalizeEvmAddress,
  normalizeHexBytes,
  normalizeTxHash,
  type EvmAddress,
  type ExternalSignerAdapter,
  type SignTransactionRequest,
  type SignTransactionResult,
} from '@stp/contracts';

/**
 * Simulated external signer sitting outside the core application trust boundary.
 * Private keys stay strictly encapsulated inside this adapter and are never
 * persisted in PostgreSQL, logs, or payment domain objects.
 */
export class LocalTestExternalSigner implements ExternalSignerAdapter {
  private readonly accountsByKeyId = new Map<string, PrivateKeyAccount>();
  private readonly signCounts = new Map<string, number>();

  constructor(keys: Readonly<Record<string, Hex>>) {
    for (const [keyId, privateKey] of Object.entries(keys)) {
      this.accountsByKeyId.set(keyId, privateKeyToAccount(privateKey));
    }
  }

  public async getSignerAddress(signerKeyId: string): Promise<EvmAddress> {
    const account = this.accountsByKeyId.get(signerKeyId);
    if (!account) {
      throw new SignerBoundaryError(`Unknown signer key ID: ${signerKeyId}`);
    }
    return normalizeEvmAddress(account.address);
  }

  public getSignInvocationCount(signerKeyId: string): number {
    return this.signCounts.get(signerKeyId) ?? 0;
  }

  public async signTransaction(request: SignTransactionRequest): Promise<SignTransactionResult> {
    const account = this.accountsByKeyId.get(request.signerKeyId);
    if (!account) {
      throw new SignerBoundaryError(`Unknown signer key ID: ${request.signerKeyId}`, {
        signerKeyId: request.signerKeyId,
      });
    }

    const accountAddress = normalizeEvmAddress(account.address);
    if (accountAddress !== request.signerAddress) {
      throw new SignerBoundaryError(
        `Signer key '${request.signerKeyId}' controls ${accountAddress}, not requested ${request.signerAddress}`,
        { signerKeyId: request.signerKeyId, expected: request.signerAddress, actual: accountAddress },
      );
    }

    if (request.nonce > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new SignerBoundaryError(`Nonce exceeds safe integer range: ${request.nonce.toString()}`);
    }

    const signedRaw = await account.signTransaction({
      type: 'eip1559',
      chainId: request.chainId,
      nonce: Number(request.nonce),
      to: getAddress(request.to),
      value: request.value,
      data: request.data,
      gas: request.gasLimit,
      maxFeePerGas: request.maxFeePerGas,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas,
    });

    const txHash = normalizeTxHash(keccak256(signedRaw));
    this.signCounts.set(request.signerKeyId, (this.signCounts.get(request.signerKeyId) ?? 0) + 1);

    return {
      signerKeyId: request.signerKeyId,
      signerAddress: accountAddress,
      chainId: request.chainId,
      nonce: request.nonce,
      transactionHash: txHash,
      signedRawTransaction: normalizeHexBytes(signedRaw),
      signedAt: new Date().toISOString(),
    };
  }
}
