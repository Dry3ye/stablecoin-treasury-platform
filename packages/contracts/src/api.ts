import { z } from 'zod';
import {
  ChainIdSchema,
  EvmAddressSchema,
  PositiveBaseUnitsSchema,
  type ChainId,
  type EvmAddress,
} from './assets.js';
import {
  FeePolicySchema,
  type Approval,
  type BroadcastAttempt,
  type PaymentIntent,
  type SigningRequest,
} from './domain.js';
import type { AccountBalanceSnapshot, JournalEntry } from './ledger.js';

export const API_ROLES = [
  'payment:create',
  'payment:approve',
  'payment:submit',
  'payment:read',
  'balance:read',
] as const;

export type ApiRole = (typeof API_ROLES)[number];
export const ApiRoleSchema = z.enum(API_ROLES);

export const ACTOR_TYPES = ['human', 'service'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];
export const ActorTypeSchema = z.enum(ACTOR_TYPES);

export const IssueApiKeyInputSchema = z.object({
  id: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  actorId: z.string().min(1).max(128),
  actorType: ActorTypeSchema,
  roles: z.array(ApiRoleSchema).min(1),
  label: z.string().min(1).max(128),
  expiresAt: z.string().datetime({ offset: true }).optional(),
});

export type IssueApiKeyInput = z.input<typeof IssueApiKeyInputSchema>;

export interface ApiKeyRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly actorType: ActorType;
  readonly roles: ReadonlyArray<ApiRole>;
  readonly label: string;
  readonly revokedAt: string | null;
  readonly expiresAt: string | null;
  readonly createdAt: string;
}

export interface AuthPrincipal {
  readonly keyId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly actorType: ActorType;
  readonly roles: ReadonlyArray<ApiRole>;
}

export const WORKER_JOB_TYPES = ['submit_payment_intent', 'reconcile_payment_intent'] as const;
export type WorkerJobType = (typeof WORKER_JOB_TYPES)[number];

export const WORKER_JOB_STATUSES = ['pending', 'claimed', 'completed', 'dead_lettered'] as const;
export type WorkerJobStatus = (typeof WORKER_JOB_STATUSES)[number];

export interface WorkerJob {
  readonly id: string;
  readonly tenantId: string;
  readonly jobType: WorkerJobType;
  readonly paymentIntentId: string;
  readonly dedupeKey: string;
  readonly payload: Record<string, unknown>;
  readonly status: WorkerJobStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly pollCount: number;
  readonly leaseEpoch: number;
  readonly claimedBy: string | null;
  readonly claimedAt: string | null;
  readonly leaseExpiresAt: string | null;
  readonly runAfter: string;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessage: string | null;
  readonly completedAt: string | null;
  readonly deadLetteredAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const ApiCreatePaymentIntentBodySchema = z.object({
  tenantId: z.string().min(1).optional(),
  walletId: z.string().min(1),
  chainId: ChainIdSchema,
  tokenAddress: EvmAddressSchema,
  recipient: EvmAddressSchema,
  amount: PositiveBaseUnitsSchema,
  feePolicy: FeePolicySchema,
  expiresAt: z.string().datetime({ offset: true }),
  submitForApproval: z.boolean().optional(),
});

export type ApiCreatePaymentIntentBody = z.input<typeof ApiCreatePaymentIntentBodySchema>;

export const ApiRequestApprovalBodySchema = z.object({
  tenantId: z.string().min(1).optional(),
  expectedVersion: z.number().int().positive(),
});

export const ApiApprovePaymentIntentBodySchema = z.object({
  tenantId: z.string().min(1).optional(),
  expectedPayloadDigest: z.string().length(64),
  expectedVersion: z.number().int().positive(),
});

export const ApiRejectPaymentIntentBodySchema = z.object({
  tenantId: z.string().min(1).optional(),
  reason: z.string().min(1).max(500),
  expectedVersion: z.number().int().positive(),
});

export const ApiSubmitPaymentIntentBodySchema = z.object({
  tenantId: z.string().min(1).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

export const ApiBalancesQuerySchema = z.object({
  tenantId: z.string().min(1).optional(),
  walletId: z.string().min(1).optional(),
  chainId: ChainIdSchema.optional(),
  tokenAddress: EvmAddressSchema.optional(),
});

export interface PaymentIntentDto {
  readonly id: string;
  readonly tenantId: string;
  readonly walletId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: string;
  readonly recipient: EvmAddress;
  readonly amount: string;
  readonly feePolicy: {
    readonly maxFeePerGasWei: string;
    readonly maxPriorityFeePerGasWei: string;
    readonly gasLimit: string;
  };
  readonly expiresAt: string;
  readonly status: PaymentIntent['status'];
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

export interface ApprovalDto {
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

export interface SigningRequestDto {
  readonly id: string;
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly signerAddress: EvmAddress;
  readonly chainId: ChainId;
  readonly nonce: string;
  readonly payloadDigest: string;
  readonly txHash: string;
  readonly signedTxDigest: string;
  readonly signerKeyId: string;
  readonly status: 'signed' | 'superseded';
  readonly createdAt: string;
}

export interface BroadcastAttemptDto {
  readonly id: string;
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly signingRequestId: string;
  readonly attemptNumber: number;
  readonly txHash: string;
  readonly nonce: string;
  readonly maxFeePerGasWei: string;
  readonly maxPriorityFeePerGasWei: string;
  readonly status: BroadcastAttempt['status'];
  readonly rpcErrorCode: string | null;
  readonly rpcErrorMessage: string | null;
  readonly blockNumber: string | null;
  readonly blockHash: string | null;
  readonly gasUsed: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface JournalEntryDto {
  readonly id: string;
  readonly tenantId: string;
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: string;
  readonly postingTier: JournalEntry['postingTier'];
  readonly referenceType: string;
  readonly referenceId: string;
  readonly reversesEntryId: string | null;
  readonly description: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly lines: ReadonlyArray<{
    readonly id: string;
    readonly accountId: string;
    readonly side: 'debit' | 'credit';
    readonly amount: string;
  }>;
}

export interface AccountBalanceDto {
  readonly accountId: string;
  readonly tenantId: string;
  readonly code: string;
  readonly accountType: AccountBalanceSnapshot['accountType'];
  readonly chainId: ChainId;
  readonly tokenAddress: EvmAddress;
  readonly assetKey: string;
  readonly finalizedBalance: string;
  readonly provisionalDelta: string;
  readonly provisionalBalance: string;
}

export function toPaymentIntentDto(intent: PaymentIntent): PaymentIntentDto {
  return {
    id: intent.id,
    tenantId: intent.tenantId,
    walletId: intent.walletId,
    chainId: intent.chainId,
    tokenAddress: intent.tokenAddress,
    assetKey: intent.assetKey,
    recipient: intent.recipient,
    amount: intent.amount.toString(),
    feePolicy: {
      maxFeePerGasWei: intent.feePolicy.maxFeePerGasWei.toString(),
      maxPriorityFeePerGasWei: intent.feePolicy.maxPriorityFeePerGasWei.toString(),
      gasLimit: intent.feePolicy.gasLimit.toString(),
    },
    expiresAt: intent.expiresAt,
    status: intent.status,
    payloadDigest: intent.payloadDigest,
    approvedDigest: intent.approvedDigest,
    approvedBy: intent.approvedBy,
    approvedAt: intent.approvedAt,
    rejectedReason: intent.rejectedReason,
    createdBy: intent.createdBy,
    version: intent.version,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
  };
}

export function toApprovalDto(approval: Approval): ApprovalDto {
  return {
    id: approval.id,
    tenantId: approval.tenantId,
    paymentIntentId: approval.paymentIntentId,
    approverId: approval.approverId,
    decision: approval.decision,
    payloadDigest: approval.payloadDigest,
    reason: approval.reason,
    invalidatedAt: approval.invalidatedAt,
    createdAt: approval.createdAt,
  };
}

export function toSigningRequestDto(sr: SigningRequest): SigningRequestDto {
  return {
    id: sr.id,
    tenantId: sr.tenantId,
    paymentIntentId: sr.paymentIntentId,
    signerAddress: sr.signerAddress,
    chainId: sr.chainId,
    nonce: sr.nonce.toString(),
    payloadDigest: sr.payloadDigest,
    txHash: sr.txHash,
    signedTxDigest: sr.signedTxDigest,
    signerKeyId: sr.signerKeyId,
    status: sr.status,
    createdAt: sr.createdAt,
  };
}

export function toBroadcastAttemptDto(ba: BroadcastAttempt): BroadcastAttemptDto {
  return {
    id: ba.id,
    tenantId: ba.tenantId,
    paymentIntentId: ba.paymentIntentId,
    signingRequestId: ba.signingRequestId,
    attemptNumber: ba.attemptNumber,
    txHash: ba.txHash,
    nonce: ba.nonce.toString(),
    maxFeePerGasWei: ba.maxFeePerGasWei.toString(),
    maxPriorityFeePerGasWei: ba.maxPriorityFeePerGasWei.toString(),
    status: ba.status,
    rpcErrorCode: ba.rpcErrorCode,
    rpcErrorMessage: ba.rpcErrorMessage,
    blockNumber: ba.blockNumber !== null ? ba.blockNumber.toString() : null,
    blockHash: ba.blockHash,
    gasUsed: ba.gasUsed !== null ? ba.gasUsed.toString() : null,
    createdAt: ba.createdAt,
    updatedAt: ba.updatedAt,
  };
}

export function toJournalEntryDto(je: JournalEntry): JournalEntryDto {
  return {
    id: je.id,
    tenantId: je.tenantId,
    chainId: je.chainId,
    tokenAddress: je.tokenAddress,
    assetKey: je.assetKey,
    postingTier: je.postingTier,
    referenceType: je.referenceType,
    referenceId: je.referenceId,
    reversesEntryId: je.reversesEntryId,
    description: je.description,
    idempotencyKey: je.idempotencyKey,
    createdAt: je.createdAt,
    lines: je.lines.map((l) => ({
      id: l.id,
      accountId: l.accountId,
      side: l.side,
      amount: l.amount.toString(),
    })),
  };
}

export function toAccountBalanceDto(snap: AccountBalanceSnapshot): AccountBalanceDto {
  return {
    accountId: snap.accountId,
    tenantId: snap.tenantId,
    code: snap.code,
    accountType: snap.accountType,
    chainId: snap.chainId,
    tokenAddress: snap.tokenAddress,
    assetKey: snap.assetKey,
    finalizedBalance: snap.finalizedBalance.toString(),
    provisionalDelta: snap.provisionalDelta.toString(),
    provisionalBalance: snap.provisionalBalance.toString(),
  };
}
