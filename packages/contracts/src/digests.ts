import { createHash } from 'node:crypto';
import type { ChainId, EvmAddress, HexBytes } from './assets.js';
import { AssetPrecisionError } from './errors.js';
import type { FeePolicy } from './domain.js';

function normalizeForCanonicalJson(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new AssetPrecisionError(`Non-integer or unsafe number cannot appear in canonical digest: ${String(value)}`);
    }
    return value;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeForCanonicalJson);
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = normalizeForCanonicalJson(v);
    }
    return sorted;
  }
  throw new AssetPrecisionError(`Unsupported type in canonical JSON: ${typeof value}`);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeForCanonicalJson(value));
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function computeHexDigest(hexBytes: HexBytes): string {
  const bytes = Buffer.from(hexBytes.slice(2), 'hex');
  return createHash('sha256').update(bytes).digest('hex');
}

export interface ApprovalBoundPayload {
  readonly tenantId: string;
  readonly walletId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly recipient: EvmAddress;
  readonly amount: bigint;
  readonly feePolicy: FeePolicy;
  readonly expiresAt: string;
}

/**
 * Computes canonical SHA-256 digest binding chain, asset, recipient, amount,
 * fee policy and expiry. Any mutation invalidates prior approvals.
 */
export function computeApprovalPayloadDigest(payload: ApprovalBoundPayload): string {
  return sha256Hex(
    canonicalJson({
      tenantId: payload.tenantId,
      walletId: payload.walletId,
      chainId: payload.chainId,
      tokenAddress: payload.tokenAddress,
      recipient: payload.recipient,
      amount: payload.amount.toString(),
      feePolicy: {
        maxFeePerGasWei: payload.feePolicy.maxFeePerGasWei.toString(),
        maxPriorityFeePerGasWei: payload.feePolicy.maxPriorityFeePerGasWei.toString(),
        gasLimit: payload.feePolicy.gasLimit.toString(),
      },
      expiresAt: new Date(payload.expiresAt).toISOString(),
    }),
  );
}

export function computeRequestDigest(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}
