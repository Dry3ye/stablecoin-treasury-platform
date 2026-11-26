import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Hex,
  type TransactionSerializedEIP1559,
  type TransactionSerializedGeneric,
} from 'viem';
import {
  SignerBoundaryError,
  normalizeEvmAddress,
  normalizeHexBytes,
  normalizeTxHash,
  type ChainId,
  type EvmAddress,
  type HexBytes,
  type TxHash,
} from '@stp/contracts';
import { ERC20_TRANSFER_ABI } from './local-evm-chain.js';

export interface VerifySignedErc20TransferParams {
  readonly signedRawTx: HexBytes;
  readonly expectedTxHash?: TxHash;
  readonly expectedSignerAddress: EvmAddress;
  readonly expectedChainId: ChainId;
  readonly expectedNonce: bigint;
  readonly expectedTokenAddress: EvmAddress;
  readonly expectedRecipient: EvmAddress;
  readonly expectedAmount: bigint;
  readonly expectedGasLimit: bigint;
  readonly expectedMaxFeePerGasWei: bigint;
  readonly expectedMaxPriorityFeePerGasWei: bigint;
  readonly metadataSignerAddress?: EvmAddress;
  readonly metadataChainId?: number;
  readonly metadataNonce?: bigint;
}

export interface VerifiedSignedTransaction {
  readonly txHash: TxHash;
  readonly recoveredSignerAddress: EvmAddress;
  readonly chainId: ChainId;
  readonly nonce: bigint;
  readonly tokenAddress: EvmAddress;
  readonly recipient: EvmAddress;
  readonly amount: bigint;
}

/**
 * Independently decodes and cryptographically verifies raw signed EIP-1559 ERC-20
 * transfer transaction bytes against the approved PaymentIntent + allocated nonce lease.
 * Never trusts metadata fields returned alongside signed bytes without cryptographic recovery.
 */
export async function verifySignedErc20TransferTransaction(
  params: VerifySignedErc20TransferParams,
): Promise<VerifiedSignedTransaction> {
  let normalizedRaw: HexBytes;
  try {
    normalizedRaw = normalizeHexBytes(params.signedRawTx);
  } catch (err) {
    throw new SignerBoundaryError(
      'External signer returned invalid hex for signedRawTransaction',
      undefined,
      err,
    );
  }

  const computedHash = normalizeTxHash(keccak256(normalizedRaw));
  if (params.expectedTxHash !== undefined) {
    let normalizedExpectedHash: TxHash;
    try {
      normalizedExpectedHash = normalizeTxHash(params.expectedTxHash);
    } catch (err) {
      throw new SignerBoundaryError('External signer returned invalid transactionHash format', undefined, err);
    }
    if (computedHash !== normalizedExpectedHash) {
      throw new SignerBoundaryError(
        `Signer returned inconsistent txHash: expected keccak256=${computedHash}, got=${normalizedExpectedHash}`,
        { computedHash, returnedHash: normalizedExpectedHash },
      );
    }
  }

  const rawHex = normalizedRaw as TransactionSerializedGeneric;

  let parsed: ReturnType<typeof parseTransaction>;
  try {
    parsed = parseTransaction(rawHex);
  } catch (err) {
    throw new SignerBoundaryError('Failed to RLP-decode signed raw transaction bytes', undefined, err);
  }

  if (parsed.type !== 'eip1559') {
    throw new SignerBoundaryError(
      `Signed transaction type mismatch: expected eip1559, got ${String(parsed.type)}`,
      { expectedType: 'eip1559', actualType: parsed.type ?? null },
    );
  }

  let recoveredSigner: EvmAddress;
  try {
    const addr = await recoverTransactionAddress({
      serializedTransaction: rawHex as TransactionSerializedEIP1559,
    });
    recoveredSigner = normalizeEvmAddress(addr);
  } catch (err) {
    throw new SignerBoundaryError(
      'Failed to recover ECDSA signer address from signed raw transaction bytes',
      undefined,
      err,
    );
  }

  const expectedSigner = normalizeEvmAddress(params.expectedSignerAddress);
  if (recoveredSigner !== expectedSigner) {
    throw new SignerBoundaryError(
      `Signed raw transaction ECDSA signer mismatch: expected ${expectedSigner}, recovered ${recoveredSigner}`,
      { expectedSigner, recoveredSigner },
    );
  }

  if (
    params.metadataSignerAddress !== undefined &&
    normalizeEvmAddress(params.metadataSignerAddress) !== expectedSigner
  ) {
    throw new SignerBoundaryError(
      `Signer response metadata address mismatch: expected ${expectedSigner}, got ${params.metadataSignerAddress}`,
    );
  }

  if (parsed.chainId !== params.expectedChainId) {
    throw new SignerBoundaryError(
      `Signed raw transaction chainId mismatch: expected ${params.expectedChainId}, got ${String(parsed.chainId)}`,
      { expectedChainId: params.expectedChainId, actualChainId: parsed.chainId ?? null },
    );
  }
  if (params.metadataChainId !== undefined && params.metadataChainId !== params.expectedChainId) {
    throw new SignerBoundaryError('Signer response metadata chainId mismatch');
  }

  if (parsed.nonce === undefined || BigInt(parsed.nonce) !== params.expectedNonce) {
    throw new SignerBoundaryError(
      `Signed raw transaction nonce mismatch: expected ${params.expectedNonce.toString()}, got ${String(parsed.nonce)}`,
      { expectedNonce: params.expectedNonce.toString(), actualNonce: parsed.nonce ?? null },
    );
  }
  if (params.metadataNonce !== undefined && params.metadataNonce !== params.expectedNonce) {
    throw new SignerBoundaryError('Signer response metadata nonce mismatch');
  }

  if (!parsed.to) {
    throw new SignerBoundaryError('Signed raw transaction is missing target token contract address (to)');
  }
  const actualTo = normalizeEvmAddress(parsed.to);
  const expectedTo = normalizeEvmAddress(params.expectedTokenAddress);
  if (actualTo !== expectedTo) {
    throw new SignerBoundaryError(
      `Signed raw transaction target contract mismatch: expected ${expectedTo}, got ${actualTo}`,
      { expectedTo, actualTo },
    );
  }

  const actualValue = parsed.value ?? 0n;
  if (actualValue !== 0n) {
    throw new SignerBoundaryError(
      `Signed raw transaction must carry 0 native value for ERC-20 transfer, got ${actualValue.toString()}`,
      { actualValue: actualValue.toString() },
    );
  }

  if (parsed.gas !== params.expectedGasLimit) {
    throw new SignerBoundaryError(
      `Signed raw transaction gas limit mismatch: expected ${params.expectedGasLimit.toString()}, got ${String(parsed.gas)}`,
      { expectedGasLimit: params.expectedGasLimit.toString(), actualGasLimit: parsed.gas?.toString() ?? null },
    );
  }

  if (parsed.maxFeePerGas !== params.expectedMaxFeePerGasWei) {
    throw new SignerBoundaryError(
      `Signed raw transaction maxFeePerGas mismatch: expected ${params.expectedMaxFeePerGasWei.toString()}, got ${String(parsed.maxFeePerGas)}`,
      {
        expectedMaxFeePerGasWei: params.expectedMaxFeePerGasWei.toString(),
        actualMaxFeePerGasWei: parsed.maxFeePerGas?.toString() ?? null,
      },
    );
  }

  if (parsed.maxPriorityFeePerGas !== params.expectedMaxPriorityFeePerGasWei) {
    throw new SignerBoundaryError(
      `Signed raw transaction maxPriorityFeePerGas mismatch: expected ${params.expectedMaxPriorityFeePerGasWei.toString()}, got ${String(parsed.maxPriorityFeePerGas)}`,
      {
        expectedMaxPriorityFeePerGasWei: params.expectedMaxPriorityFeePerGasWei.toString(),
        actualMaxPriorityFeePerGasWei: parsed.maxPriorityFeePerGas?.toString() ?? null,
      },
    );
  }

  if (!parsed.data) {
    throw new SignerBoundaryError('Signed raw transaction is missing ERC-20 transfer calldata');
  }

  const actualData = normalizeHexBytes(parsed.data);
  const expectedRecipient = normalizeEvmAddress(params.expectedRecipient);
  const expectedCalldata = normalizeHexBytes(
    encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: 'transfer',
      args: [getAddress(expectedRecipient), params.expectedAmount],
    }),
  );

  let decoded: ReturnType<typeof decodeFunctionData<typeof ERC20_TRANSFER_ABI>>;
  try {
    decoded = decodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      data: actualData as Hex,
    });
  } catch (err) {
    throw new SignerBoundaryError(
      'Signed raw transaction calldata failed ERC-20 transfer ABI decoding',
      undefined,
      err,
    );
  }

  if (decoded.functionName !== 'transfer') {
    throw new SignerBoundaryError(
      `Signed raw transaction invokes unexpected function '${decoded.functionName}', expected 'transfer'`,
    );
  }

  const [decodedRecipientRaw, decodedAmount] = decoded.args;
  const decodedRecipient = normalizeEvmAddress(decodedRecipientRaw);
  if (decodedRecipient !== expectedRecipient) {
    throw new SignerBoundaryError(
      `Signed raw transaction ERC-20 transfer recipient mismatch: expected ${expectedRecipient}, got ${decodedRecipient}`,
      { expectedRecipient, decodedRecipient },
    );
  }

  if (decodedAmount !== params.expectedAmount) {
    throw new SignerBoundaryError(
      `Signed raw transaction ERC-20 transfer amount mismatch: expected ${params.expectedAmount.toString()}, got ${decodedAmount.toString()}`,
      {
        expectedAmount: params.expectedAmount.toString(),
        decodedAmount: decodedAmount.toString(),
      },
    );
  }

  if (actualData !== expectedCalldata) {
    throw new SignerBoundaryError(
      'Signed raw transaction calldata bytes differ from canonical ERC-20 transfer encoding',
      { expectedCalldata, actualData },
    );
  }

  return {
    txHash: computedHash,
    recoveredSignerAddress: recoveredSigner,
    chainId: params.expectedChainId,
    nonce: params.expectedNonce,
    tokenAddress: expectedTo,
    recipient: expectedRecipient,
    amount: params.expectedAmount,
  };
}
