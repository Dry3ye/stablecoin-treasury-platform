import { z } from 'zod';
import { AssetMismatchError, AssetPrecisionError, ValidationError } from './errors.js';

export const MAX_UINT256 = (1n << 256n) - 1n;

export type ChainId = number & { readonly __brand: 'ChainId' };
export type EvmAddress = `0x${string}` & { readonly __brand: 'EvmAddress' };
export type TxHash = `0x${string}` & { readonly __brand: 'TxHash' };
export type HexBytes = `0x${string}` & { readonly __brand: 'HexBytes' };
export type AssetKey = `${number}:0x${string}`;

const EVM_ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH_REGEX = /^0x[0-9a-fA-F]{64}$/;
const HEX_BYTES_REGEX = /^0x([0-9a-fA-F]{2})*$/;
const STRICT_UINT_REGEX = /^(0|[1-9][0-9]*)$/;
const STRICT_DECIMAL_REGEX = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

export function parseChainId(value: number): ChainId {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`Invalid chainId: ${String(value)}. Expected positive safe integer.`);
  }
  return value as ChainId;
}

export function normalizeEvmAddress(address: string): EvmAddress {
  if (typeof address !== 'string' || !EVM_ADDRESS_REGEX.test(address)) {
    throw new ValidationError(`Invalid EVM address: ${String(address)}`);
  }
  return address.toLowerCase() as EvmAddress;
}

export function normalizeTxHash(hash: string): TxHash {
  if (typeof hash !== 'string' || !TX_HASH_REGEX.test(hash)) {
    throw new ValidationError(`Invalid transaction hash: ${String(hash)}`);
  }
  return hash.toLowerCase() as TxHash;
}

export function normalizeHexBytes(hex: string): HexBytes {
  if (typeof hex !== 'string' || !HEX_BYTES_REGEX.test(hex)) {
    throw new ValidationError('Invalid even-length 0x-prefixed hex bytes');
  }
  return hex.toLowerCase() as HexBytes;
}

/**
 * Token identity is strictly (chainId, tokenAddress). Symbols never establish identity.
 */
export function makeAssetKey(chainId: ChainId, tokenAddress: EvmAddress): AssetKey {
  return `${chainId as number}:${tokenAddress as `0x${string}`}`;
}

export const ChainIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(parseChainId);
export const EvmAddressSchema = z.string().regex(EVM_ADDRESS_REGEX, 'Expected 20-byte 0x EVM address').transform(normalizeEvmAddress);
export const TxHashSchema = z.string().regex(TX_HASH_REGEX, 'Expected 32-byte 0x hash').transform(normalizeTxHash);
export const HexBytesSchema = z.string().regex(HEX_BYTES_REGEX, 'Expected 0x-prefixed hex bytes').transform(normalizeHexBytes);

/**
 * Parses integer base units strictly without floating-point conversion.
 * Rejects decimals, scientific notation, whitespace, negative values, and values above uint256.
 */
export function parseBaseUnits(value: bigint | string | number): bigint {
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      throw new AssetPrecisionError(`Numeric amount must be a finite safe integer; got ${String(value)}`);
    }
    parsed = BigInt(value);
  } else if (typeof value === 'string') {
    if (!STRICT_UINT_REGEX.test(value)) {
      throw new AssetPrecisionError(
        `String base-unit amount must be an exact non-negative integer without whitespace, decimals, or exponents; got "${value}"`,
      );
    }
    parsed = BigInt(value);
  } else {
    throw new AssetPrecisionError(`Unsupported base-unit amount type: ${typeof value}`);
  }

  if (parsed < 0n) {
    throw new AssetPrecisionError(`Base-unit amount cannot be negative; got ${parsed.toString()}`);
  }
  if (parsed > MAX_UINT256) {
    throw new AssetPrecisionError(`Base-unit amount exceeds uint256 maximum`);
  }
  return parsed;
}

export function parsePositiveBaseUnits(value: bigint | string | number): bigint {
  const parsed = parseBaseUnits(value);
  if (parsed <= 0n) {
    throw new AssetPrecisionError(`Positive base-unit amount required; got ${parsed.toString()}`);
  }
  return parsed;
}

export const BaseUnitsSchema = z
  .union([z.bigint(), z.string(), z.number()])
  .transform((v) => parseBaseUnits(v));

export const PositiveBaseUnitsSchema = z
  .union([z.bigint(), z.string(), z.number()])
  .transform((v) => parsePositiveBaseUnits(v));

/**
 * Converts a canonical decimal display string (e.g. "125.50") to integer base units
 * using exact string arithmetic. Never uses Number/parseFloat.
 */
export function parseDisplayAmountToBaseUnits(displayAmount: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new AssetPrecisionError(`Invalid token decimals: ${String(decimals)}`);
  }
  if (typeof displayAmount !== 'string' || !STRICT_DECIMAL_REGEX.test(displayAmount)) {
    throw new AssetPrecisionError(`Invalid decimal display amount: "${String(displayAmount)}"`);
  }

  const [wholePart, fracPart = ''] = displayAmount.split('.');
  if (fracPart.length > decimals) {
    throw new AssetPrecisionError(
      `Display amount "${displayAmount}" has ${fracPart.length} fractional digits, exceeding asset decimals (${decimals})`,
    );
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const combined = `${wholePart ?? '0'}${paddedFrac}`.replace(/^0+(?=\d)/, '');
  return parseBaseUnits(combined === '' ? '0' : combined);
}

/**
 * Formats integer base units into an exact canonical decimal string without float precision loss.
 */
export function formatBaseUnits(amount: bigint, decimals: number): string {
  const validated = parseBaseUnits(amount);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new AssetPrecisionError(`Invalid token decimals: ${String(decimals)}`);
  }
  if (decimals === 0) {
    return validated.toString();
  }
  const raw = validated.toString().padStart(decimals + 1, '0');
  const splitIdx = raw.length - decimals;
  const whole = raw.slice(0, splitIdx);
  const frac = raw.slice(splitIdx);
  return `${whole}.${frac}`;
}

export interface SupportedAsset {
  readonly id: string;
  readonly tenantId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: AssetKey;
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly finalityConfirmations: number;
  readonly active: boolean;
  readonly createdAt: string;
}

export const RegisterSupportedAssetInputSchema = z.object({
  id: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  chainId: ChainIdSchema,
  tokenAddress: EvmAddressSchema,
  symbol: z.string().min(1).max(32),
  name: z.string().min(1).max(128),
  decimals: z.number().int().min(0).max(18),
  finalityConfirmations: z.number().int().min(1).max(256).default(12),
});

export type RegisterSupportedAssetInput = z.input<typeof RegisterSupportedAssetInputSchema>;

export interface AssetAmount {
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: AssetKey;
  readonly amount: bigint;
}

export function createAssetAmount(
  chainId: number,
  tokenAddress: string,
  amount: bigint | string | number,
): AssetAmount {
  const c = parseChainId(chainId);
  const addr = normalizeEvmAddress(tokenAddress);
  const amt = parseBaseUnits(amount);
  return {
    chainId: c,
    tokenAddress: addr,
    assetKey: makeAssetKey(c, addr),
    amount: amt,
  };
}

export function assertSameAsset(
  left: Pick<AssetAmount, 'chainId' | 'tokenAddress'>,
  right: Pick<AssetAmount, 'chainId' | 'tokenAddress'>,
): void {
  if (left.chainId !== right.chainId || left.tokenAddress !== right.tokenAddress) {
    throw new AssetMismatchError(
      `Cannot combine or compare distinct assets: (${left.chainId}, ${left.tokenAddress}) vs (${right.chainId}, ${right.tokenAddress})`,
      {
        leftChainId: left.chainId,
        leftTokenAddress: left.tokenAddress,
        rightChainId: right.chainId,
        rightTokenAddress: right.tokenAddress,
      },
    );
  }
}

export function addAssetAmounts(left: AssetAmount, right: AssetAmount): AssetAmount {
  assertSameAsset(left, right);
  const sum = parseBaseUnits(left.amount + right.amount);
  return {
    chainId: left.chainId,
    tokenAddress: left.tokenAddress,
    assetKey: left.assetKey,
    amount: sum,
  };
}

export function subtractAssetAmounts(left: AssetAmount, right: AssetAmount): AssetAmount {
  assertSameAsset(left, right);
  if (left.amount < right.amount) {
    throw new AssetPrecisionError(
      `Insufficient asset amount: ${left.amount.toString()} < ${right.amount.toString()}`,
      { assetKey: left.assetKey },
    );
  }
  return {
    chainId: left.chainId,
    tokenAddress: left.tokenAddress,
    assetKey: left.assetKey,
    amount: left.amount - right.amount,
  };
}
