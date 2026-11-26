import { z } from 'zod';
import {
  ChainIdSchema,
  EvmAddressSchema,
  HexBytesSchema,
  PositiveBaseUnitsSchema,
  TxHashSchema,
  parsePositiveBaseUnits,
  type AssetKey,
  type ChainId,
  type EvmAddress,
  type HexBytes,
  type TxHash,
} from './assets.js';
import type { PaymentStatus } from './state-machine.js';

export const FeePolicySchema = z.object({
  maxFeePerGasWei: PositiveBaseUnitsSchema,
  maxPriorityFeePerGasWei: z
    .union([z.bigint(), z.string(), z.number()])
    .transform((v) => {
      const n = BigInt(v);
      if (n < 0n) throw new Error('maxPriorityFeePerGasWei cannot be negative');
      return n;
    }),
  gasLimit: PositiveBaseUnitsSchema,
});

export interface FeePolicy {
  readonly maxFeePerGasWei: bigint;
  readonly maxPriorityFeePerGasWei: bigint;
  readonly gasLimit: bigint;
}

export const RegisterWalletInputSchema = z.object({
  id: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  label: z.string().min(1).max(128),
  address: EvmAddressSchema,
  signerKeyId: z.string().min(1).max(128),
});

export type RegisterWalletInput = z.input<typeof RegisterWalletInputSchema>;

export interface Wallet {
  readonly id: string;
  readonly tenantId: string;
  readonly label: string;
  readonly address: EvmAddress;
  readonly signerKeyId: string;
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: string;
}

export const CreatePaymentIntentInputSchema = z.object({
  id: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  walletId: z.string().min(1),
  chainId: ChainIdSchema,
  tokenAddress: EvmAddressSchema,
  recipient: EvmAddressSchema,
  amount: z.union([z.bigint(), z.string(), z.number()]).transform((v) => parsePositiveBaseUnits(v)),
  feePolicy: FeePolicySchema,
  expiresAt: z.string().datetime({ offset: true }),
  createdBy: z.string().min(1),
  idempotencyKey: z.string().min(1).max(255),
  autoSubmitForApproval: z.boolean().optional(),
});

export type CreatePaymentIntentInput = z.input<typeof CreatePaymentIntentInputSchema>;

export const MutatePaymentIntentInputSchema = z.object({
  tenantId: z.string().min(1),
  paymentIntentId: z.string().min(1),
  expectedVersion: z.number().int().positive(),
  chainId: ChainIdSchema.optional(),
  tokenAddress: EvmAddressSchema.optional(),
  recipient: EvmAddressSchema.optional(),
  amount: z
    .union([z.bigint(), z.string(), z.number()])
    .transform((v) => parsePositiveBaseUnits(v))
    .optional(),
  feePolicy: FeePolicySchema.optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  updatedBy: z.string().min(1),
});

export type MutatePaymentIntentInput = z.input<typeof MutatePaymentIntentInputSchema>;

export interface PaymentIntent {
  readonly id: string;
  readonly tenantId: string;
  readonly walletId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: AssetKey;
  readonly recipient: EvmAddress;
  readonly amount: bigint;
  readonly feePolicy: FeePolicy;
  readonly expiresAt: string;
  readonly status: PaymentStatus;
  readonly payloadDigest: string;
  readonly approvedDigest: string | null;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly rejectedReason: string | null;
  readonly createdBy: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const ApprovePaymentIntentInputSchema = z.object({
  tenantId: z.string().min(1),
  paymentIntentId: z.string().min(1),
  approverId: z.string().min(1),
  expectedPayloadDigest: z.string().length(64),
  expectedVersion: z.number().int().positive(),
  idempotencyKey: z.string().min(1).max(255).optional(),
});

export type ApprovePaymentIntentInput = z.input<typeof ApprovePaymentIntentInputSchema>;

export interface Approval {
  readonly id: string;
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly approverId: string;
  readonly decision: 'approved' | 'rejected';
  readonly payloadDigest: string;
  readonly reason: string | null;
  readonly invalidatedAt: string | null;
  readonly createdAt: string;
}

export interface SigningRequest {
  readonly id: string;
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly signerAddress: EvmAddress;
  readonly chainId: ChainId;
  readonly nonce: bigint;
  readonly payloadDigest: string;
  readonly txHash: TxHash;
  readonly signedRawTx: HexBytes;
  readonly signedTxDigest: string;
  readonly signerKeyId: string;
  readonly status: 'signed' | 'superseded';
  readonly createdAt: string;
}

export type BroadcastAttemptStatus =
  | 'persisted_before_broadcast'
  | 'broadcasting'
  | 'broadcasted'
  | 'uncertain_timeout'
  | 'included'
  | 'finalized'
  | 'reverted'
  | 'dropped'
  | 'replaced';

export interface BroadcastAttempt {
  readonly id: string;
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly signingRequestId: string;
  readonly attemptNumber: number;
  readonly txHash: TxHash;
  readonly nonce: bigint;
  readonly maxFeePerGasWei: bigint;
  readonly maxPriorityFeePerGasWei: bigint;
  readonly status: BroadcastAttemptStatus;
  readonly rpcErrorCode: string | null;
  readonly rpcErrorMessage: string | null;
  readonly blockNumber: bigint | null;
  readonly blockHash: TxHash | null;
  readonly gasUsed: bigint | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OutboxEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
  readonly publishedAt: string | null;
}

export const HexSchemas = {
  TxHashSchema,
  HexBytesSchema,
};
