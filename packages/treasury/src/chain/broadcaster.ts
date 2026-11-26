import { randomUUID } from 'node:crypto';
import { encodeFunctionData, getAddress } from 'viem';
import {
  ApprovalPolicyError,
  BroadcastTimeoutError,
  ConcurrencyConflictError,
  ExternalRpcError,
  PaymentIntentNotFoundError,
  ReconciliationRequiredError,
  SignerBoundaryError,
  assertValidPaymentTransition,
  computeHexDigest,
  normalizeEvmAddress,
  normalizeHexBytes,
  normalizeTxHash,
  parseChainId,
  type BroadcastAttempt,
  type BroadcastAttemptStatus,
  type EvmAddress,
  type EvmRpcAdapter,
  type ExternalSignerAdapter,
  type HexBytes,
  type PaymentIntent,
  type SigningRequest,
  type TxHash,
} from '@stp/contracts';
import {
  rowBigInt,
  rowInt,
  rowIsoTimestamp,
  type DatabaseClient,
  type DatabaseTransaction,
  type QueryExecutor,
} from '../db/types.js';
import {
  PaymentIntentService,
  mapPaymentIntentRow,
} from '../payments/payment-service.js';
import { NonceCoordinator } from '../signer/nonce-coordinator.js';
import { ERC20_TRANSFER_ABI } from './local-evm-chain.js';
import { verifySignedErc20TransferTransaction } from './tx-verification.js';

interface SigningRequestRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  payment_intent_id: string;
  signer_address: string;
  chain_id: unknown;
  nonce: unknown;
  payload_digest: string;
  tx_hash: string;
  signed_raw_tx: string;
  signed_tx_digest: string;
  signer_key_id: string;
  status: 'signed' | 'superseded';
  created_at: unknown;
}

interface BroadcastAttemptRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  payment_intent_id: string;
  signing_request_id: string;
  attempt_number: unknown;
  tx_hash: string;
  nonce: unknown;
  max_fee_per_gas: unknown;
  max_priority_fee_per_gas: unknown;
  status: BroadcastAttemptStatus;
  rpc_error_code: string | null;
  rpc_error_message: string | null;
  block_number: unknown;
  block_hash: string | null;
  gas_used: unknown;
  created_at: unknown;
  updated_at: unknown;
}

export function mapSigningRequestRow(row: SigningRequestRow): SigningRequest {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    paymentIntentId: row.payment_intent_id,
    signerAddress: normalizeEvmAddress(row.signer_address),
    chainId: parseChainId(rowInt(row.chain_id, 'chain_id')),
    nonce: rowBigInt(row.nonce, 'nonce'),
    payloadDigest: row.payload_digest,
    txHash: normalizeTxHash(row.tx_hash),
    signedRawTx: normalizeHexBytes(row.signed_raw_tx),
    signedTxDigest: row.signed_tx_digest,
    signerKeyId: row.signer_key_id,
    status: row.status,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
  };
}

export function mapBroadcastAttemptRow(row: BroadcastAttemptRow): BroadcastAttempt {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    paymentIntentId: row.payment_intent_id,
    signingRequestId: row.signing_request_id,
    attemptNumber: rowInt(row.attempt_number, 'attempt_number'),
    txHash: normalizeTxHash(row.tx_hash),
    nonce: rowBigInt(row.nonce, 'nonce'),
    maxFeePerGasWei: rowBigInt(row.max_fee_per_gas, 'max_fee_per_gas'),
    maxPriorityFeePerGasWei: rowBigInt(row.max_priority_fee_per_gas, 'max_priority_fee_per_gas'),
    status: row.status,
    rpcErrorCode: row.rpc_error_code,
    rpcErrorMessage: row.rpc_error_message,
    blockNumber: row.block_number !== null ? rowBigInt(row.block_number, 'block_number') : null,
    blockHash: row.block_hash !== null ? normalizeTxHash(row.block_hash) : null,
    gasUsed: row.gas_used !== null ? rowBigInt(row.gas_used, 'gas_used') : null,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
    updatedAt: rowIsoTimestamp(row.updated_at, 'updated_at'),
  };
}

export interface SubmitPaymentResult {
  readonly disposition:
    | 'submitted'
    | 'already_submitted'
    | 'already_in_flight'
    | 'broadcast_uncertain';
  readonly replayed: boolean;
  readonly requiresReconciliation: boolean;
  readonly intent: PaymentIntent;
  readonly signingRequest: SigningRequest | null;
  readonly broadcastAttempt: BroadcastAttempt | null;
  readonly errorCode?: string;
}

export interface PaymentBroadcasterOptions {
  readonly db: DatabaseClient;
  readonly paymentService: PaymentIntentService;
  readonly nonceCoordinator: NonceCoordinator;
  readonly signer: ExternalSignerAdapter;
  readonly rpc: EvmRpcAdapter;
  readonly nowFn?: () => Date;
  /** Test hook invoked right after reserving nonce + transitioning to 'signing', before external signer call. */
  readonly afterNonceReservedHook?: (ctx: {
    intent: PaymentIntent;
    nonce: bigint;
  }) => Promise<void>;
  /** Test hook invoked right after external signer returns signed tx, before persisting signing_requests. */
  readonly afterSigningBeforePersistHook?: (ctx: {
    intent: PaymentIntent;
    nonce: bigint;
    txHash: TxHash;
  }) => Promise<void>;
  /** Test hook invoked right after persisting signed tx and before RPC broadcast. */
  readonly beforeBroadcastHook?: (ctx: {
    intent: PaymentIntent;
    signingRequest: SigningRequest;
    broadcastAttempt: BroadcastAttempt;
  }) => Promise<void>;
  /** Test hook invoked right after RPC accepts raw tx and before DB records 'submitted'. */
  readonly afterRpcAcceptBeforeDbHook?: (ctx: {
    intent: PaymentIntent;
    signingRequest: SigningRequest;
    broadcastAttempt: BroadcastAttempt;
    acceptedTxHash: TxHash;
  }) => Promise<void>;
}

export class PaymentBroadcaster {
  private readonly db: DatabaseClient;
  private readonly paymentService: PaymentIntentService;
  private readonly nonceCoordinator: NonceCoordinator;
  private readonly signer: ExternalSignerAdapter;
  private readonly rpc: EvmRpcAdapter;
  private readonly nowFn: () => Date;
  private readonly afterNonceReservedHook?: PaymentBroadcasterOptions['afterNonceReservedHook'];
  private readonly afterSigningBeforePersistHook?: PaymentBroadcasterOptions['afterSigningBeforePersistHook'];
  private readonly beforeBroadcastHook?: PaymentBroadcasterOptions['beforeBroadcastHook'];
  private readonly afterRpcAcceptBeforeDbHook?: PaymentBroadcasterOptions['afterRpcAcceptBeforeDbHook'];

  constructor(options: PaymentBroadcasterOptions) {
    this.db = options.db;
    this.paymentService = options.paymentService;
    this.nonceCoordinator = options.nonceCoordinator;
    this.signer = options.signer;
    this.rpc = options.rpc;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.afterNonceReservedHook = options.afterNonceReservedHook;
    this.afterSigningBeforePersistHook = options.afterSigningBeforePersistHook;
    this.beforeBroadcastHook = options.beforeBroadcastHook;
    this.afterRpcAcceptBeforeDbHook = options.afterRpcAcceptBeforeDbHook;
  }

  /**
   * Recovers a crashed submission from persisted PostgreSQL state after process restart.
   * Safe across crashes after nonce reservation, after signing, before broadcast, and after RPC acceptance.
   */
  public async recoverCrashedSubmission(params: {
    tenantId: string;
    paymentIntentId: string;
    assertExecutionActive?: () => Promise<void>;
  }): Promise<SubmitPaymentResult> {
    return this.submitPaymentIntent({
      tenantId: params.tenantId,
      paymentIntentId: params.paymentIntentId,
      resumeCrashed: true,
      ...(params.assertExecutionActive ? { assertExecutionActive: params.assertExecutionActive } : {}),
    });
  }

  public async submitPaymentIntent(params: {
    tenantId: string;
    paymentIntentId: string;
    expectedVersion?: number;
    resumeCrashed?: boolean;
    assertExecutionActive?: () => Promise<void>;
  }): Promise<SubmitPaymentResult> {
    const initial = await this.paymentService.getPaymentIntent(params.tenantId, params.paymentIntentId);
    const wallet = await this.paymentService.getWallet(params.tenantId, initial.walletId);
    const onChainPendingNonce = await this.rpc.getTransactionCount(wallet.address, 'pending');

    let expiredError: ApprovalPolicyError | null = null;

    const prepared = await this.db.transaction(async (tx) => {
      const intentRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [params.tenantId, params.paymentIntentId],
      );
      const intentRow = intentRes.rows[0];
      if (!intentRow) {
        throw new PaymentIntentNotFoundError(`PaymentIntent ${params.paymentIntentId} not found`);
      }
      const intent = mapPaymentIntentRow(intentRow as never);

      if (params.expectedVersion !== undefined && intent.version !== params.expectedVersion) {
        throw new ConcurrencyConflictError(
          `Version mismatch on submit: expected ${params.expectedVersion}, actual ${intent.version}`,
        );
      }

      if (intent.status === 'submitted' || intent.status === 'included' || intent.status === 'finalized') {
        const latestAttempt = await this.getLatestBroadcastAttempt(tx, intent.tenantId, intent.id);
        const latestSigning = latestAttempt
          ? await this.getSigningRequestById(tx, intent.tenantId, latestAttempt.signingRequestId)
          : null;
        return {
          mode: 'already_submitted' as const,
          intent,
          broadcastAttempt: latestAttempt,
          signingRequest: latestSigning,
        };
      }

      if (intent.status === 'signing') {
        if (!params.resumeCrashed) {
          return {
            mode: 'already_in_flight' as const,
            intent,
          };
        }
        const existingSigning = await this.getActiveSigningRequestForIntent(tx, intent.tenantId, intent.id);
        const existingAttempt = await this.getLatestBroadcastAttempt(tx, intent.tenantId, intent.id);
        if (existingSigning && existingAttempt) {
          return {
            mode: 'resume_persisted_signed' as const,
            intent,
            broadcastAttempt: existingAttempt,
            signingRequest: existingSigning,
          };
        }
        const activeLease = await this.nonceCoordinator.getActiveLease(tx, intent.tenantId, intent.id);
        if (!activeLease) {
          throw new ReconciliationRequiredError(
            `PaymentIntent ${intent.id} is stuck in 'signing' without an active nonce lease`,
          );
        }
        return {
          mode: 'needs_signing' as const,
          intent,
          leaseNonce: activeLease.nonce,
          signerAddress: wallet.address,
          signerKeyId: wallet.signerKeyId,
        };
      }

      if (intent.status === 'unknown') {
        throw new ReconciliationRequiredError(
          `PaymentIntent ${intent.id} is in 'unknown' state from an uncertain broadcast; reconcile before retry or replacement`,
          { paymentIntentId: intent.id },
        );
      }

      if (intent.status === 'signed') {
        const latestAttempt = await this.getLatestBroadcastAttempt(tx, intent.tenantId, intent.id);
        const latestSigning = latestAttempt
          ? await this.getSigningRequestById(tx, intent.tenantId, latestAttempt.signingRequestId)
          : null;
        if (!latestAttempt || !latestSigning) {
          throw new ReconciliationRequiredError(
            `PaymentIntent ${intent.id} is 'signed' without persisted broadcast attempt`,
          );
        }
        if (latestAttempt.status === 'broadcasting' && !params.resumeCrashed) {
          return {
            mode: 'already_in_flight' as const,
            intent,
          };
        }
        if (latestAttempt.status === 'uncertain_timeout') {
          throw new ReconciliationRequiredError(
            `PaymentIntent ${intent.id} has an uncertain broadcast attempt; reconcile before retry`,
          );
        }
        return {
          mode: 'resume_persisted_signed' as const,
          intent,
          broadcastAttempt: latestAttempt,
          signingRequest: latestSigning,
        };
      }

      if (intent.status !== 'approved' && intent.status !== 'reorged') {
        assertValidPaymentTransition(intent.status, 'signing');
      }

      if (this.nowFn().getTime() >= new Date(intent.expiresAt).getTime()) {
        assertValidPaymentTransition(intent.status, 'expired');
        await tx.query(
          `UPDATE payment_intents SET status = 'expired', version = version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2`,
          [intent.tenantId, intent.id],
        );
        await this.appendOutbox(tx, intent.tenantId, intent.id, 'payment_intent.expired', {
          paymentIntentId: intent.id,
        });
        expiredError = new ApprovalPolicyError(`PaymentIntent ${intent.id} expired before submission`, {
          paymentIntentId: intent.id,
          expiresAt: intent.expiresAt,
        });
        return { mode: 'expired' as const, intent };
      }

      if (!intent.approvedDigest || intent.approvedDigest !== intent.payloadDigest) {
        throw new ApprovalPolicyError(
          `PaymentIntent ${intent.id} lacks matching approval digest`,
          {
            paymentIntentId: intent.id,
            approvedDigest: intent.approvedDigest,
            payloadDigest: intent.payloadDigest,
          },
        );
      }

      await this.paymentService.getSupportedAsset(intent.tenantId, intent.chainId, intent.tokenAddress, tx);

      const lease = await this.nonceCoordinator.acquireNonceForIntent(tx, {
        tenantId: intent.tenantId,
        paymentIntentId: intent.id,
        signerAddress: wallet.address,
        chainId: intent.chainId,
        onChainPendingNonce,
      });

      assertValidPaymentTransition(intent.status, 'signing');
      const updatedRes = await tx.query<Record<string, unknown>>(
        `UPDATE payment_intents
         SET status = 'signing', version = version + 1, updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [intent.tenantId, intent.id],
      );
      const updatedIntent = mapPaymentIntentRow(updatedRes.rows[0] as never);

      await this.appendOutbox(tx, intent.tenantId, intent.id, 'payment_intent.signing', {
        paymentIntentId: intent.id,
        nonce: lease.nonce.toString(),
        signerAddress: wallet.address,
      });

      return {
        mode: 'needs_signing' as const,
        intent: updatedIntent,
        leaseNonce: lease.nonce,
        signerAddress: wallet.address,
        signerKeyId: wallet.signerKeyId,
      };
    });

    if (expiredError) {
      throw expiredError;
    }

    if (prepared.mode === 'already_submitted') {
      return {
        disposition: 'already_submitted',
        replayed: true,
        requiresReconciliation: false,
        intent: prepared.intent,
        signingRequest: prepared.signingRequest,
        broadcastAttempt: prepared.broadcastAttempt,
      };
    }

    if (prepared.mode === 'already_in_flight') {
      return {
        disposition: 'already_in_flight',
        replayed: true,
        requiresReconciliation: false,
        intent: prepared.intent,
        signingRequest: null,
        broadcastAttempt: null,
      };
    }

    let intentAfterSign: PaymentIntent;
    let signingRequest: SigningRequest;
    let broadcastAttempt: BroadcastAttempt;

    if (prepared.mode === 'resume_persisted_signed') {
      intentAfterSign = prepared.intent;
      signingRequest = prepared.signingRequest;
      broadcastAttempt = prepared.broadcastAttempt;

      // Before broadcasting a persisted signed tx on recovery, verify if the RPC node already accepted/mined it.
      const [existingReceipt, existingPending] = await Promise.all([
        this.rpc.getTransactionReceipt(signingRequest.txHash),
        this.rpc.getTransactionByHash(signingRequest.txHash),
      ]);
      if (existingReceipt || existingPending) {
        return this.recordBroadcastAccepted({
          intent: intentAfterSign,
          signingRequest,
          broadcastAttempt,
          replayed: true,
        });
      }
    } else if (prepared.mode === 'needs_signing') {
      if (this.afterNonceReservedHook) {
        await this.afterNonceReservedHook({
          intent: prepared.intent,
          nonce: prepared.leaseNonce,
        });
      }

      if (params.assertExecutionActive) {
        await params.assertExecutionActive();
      }

      const calldata = normalizeHexBytes(
        encodeFunctionData({
          abi: ERC20_TRANSFER_ABI,
          functionName: 'transfer',
          args: [getAddress(prepared.intent.recipient), prepared.intent.amount],
        }),
      );

      const signed = await this.signer.signTransaction({
        tenantId: prepared.intent.tenantId,
        paymentIntentId: prepared.intent.id,
        signerKeyId: prepared.signerKeyId,
        signerAddress: prepared.signerAddress,
        chainId: prepared.intent.chainId,
        to: prepared.intent.tokenAddress,
        data: calldata,
        value: 0n,
        nonce: prepared.leaseNonce,
        gasLimit: prepared.intent.feePolicy.gasLimit,
        maxFeePerGas: prepared.intent.feePolicy.maxFeePerGasWei,
        maxPriorityFeePerGas: prepared.intent.feePolicy.maxPriorityFeePerGasWei,
        approvalPayloadDigest: prepared.intent.approvedDigest!,
      });

      await verifySignedErc20TransferTransaction({
        signedRawTx: signed.signedRawTransaction,
        expectedTxHash: signed.transactionHash,
        expectedSignerAddress: prepared.signerAddress,
        expectedChainId: prepared.intent.chainId,
        expectedNonce: prepared.leaseNonce,
        expectedTokenAddress: prepared.intent.tokenAddress,
        expectedRecipient: prepared.intent.recipient,
        expectedAmount: prepared.intent.amount,
        expectedGasLimit: prepared.intent.feePolicy.gasLimit,
        expectedMaxFeePerGasWei: prepared.intent.feePolicy.maxFeePerGasWei,
        expectedMaxPriorityFeePerGasWei: prepared.intent.feePolicy.maxPriorityFeePerGasWei,
        metadataSignerAddress: signed.signerAddress,
        metadataChainId: signed.chainId,
        metadataNonce: signed.nonce,
      });

      if (this.afterSigningBeforePersistHook) {
        await this.afterSigningBeforePersistHook({
          intent: prepared.intent,
          nonce: signed.nonce,
          txHash: signed.transactionHash,
        });
      }

      if (params.assertExecutionActive) {
        await params.assertExecutionActive();
      }

      // CRITICAL INVARIANT (§8): Persist signed transaction identity BEFORE broadcasting.
      const persisted = await this.persistSignedAttemptBeforeBroadcast({
        intentId: prepared.intent.id,
        tenantId: prepared.intent.tenantId,
        signerAddress: prepared.signerAddress,
        chainId: prepared.intent.chainId,
        nonce: signed.nonce,
        payloadDigest: prepared.intent.payloadDigest,
        txHash: signed.transactionHash,
        signedRawTx: signed.signedRawTransaction,
        signerKeyId: signed.signerKeyId,
        maxFeePerGasWei: prepared.intent.feePolicy.maxFeePerGasWei,
        maxPriorityFeePerGasWei: prepared.intent.feePolicy.maxPriorityFeePerGasWei,
      });

      intentAfterSign = persisted.intent;
      signingRequest = persisted.signingRequest;
      broadcastAttempt = persisted.broadcastAttempt;
    } else {
      throw new Error('Unexpected preparation state');
    }

    if (this.beforeBroadcastHook) {
      await this.beforeBroadcastHook({
        intent: intentAfterSign,
        signingRequest,
        broadcastAttempt,
      });
    }

    if (params.assertExecutionActive) {
      await params.assertExecutionActive();
    }

    return this.broadcastPersistedAttempt({
      intent: intentAfterSign,
      signingRequest,
      broadcastAttempt,
      expectedSignerAddress: wallet.address,
      allowClaimFromBroadcasting: Boolean(params.resumeCrashed),
      ...(params.assertExecutionActive ? { assertExecutionActive: params.assertExecutionActive } : {}),
    });
  }

  /**
   * Issues a fee-bumped replacement transaction linked to the SAME PaymentIntent and SAME leased nonce.
   */
  public async replacePaymentTransaction(params: {
    tenantId: string;
    paymentIntentId: string;
    newMaxFeePerGasWei: bigint;
    newMaxPriorityFeePerGasWei: bigint;
  }): Promise<SubmitPaymentResult> {
    const initial = await this.paymentService.getPaymentIntent(params.tenantId, params.paymentIntentId);
    const wallet = await this.paymentService.getWallet(params.tenantId, initial.walletId);

    if (initial.status === 'unknown') {
      const latest = await this.getLatestBroadcastAttempt(this.db, initial.tenantId, initial.id);
      if (latest) {
        const [receipt, pendingTx] = await Promise.all([
          this.rpc.getTransactionReceipt(latest.txHash),
          this.rpc.getTransactionByHash(latest.txHash),
        ]);
        if (receipt || pendingTx) {
          throw new ReconciliationRequiredError(
            `Uncertain tx ${latest.txHash} already exists on-chain or in mempool; reconcile before replacing`,
            { txHash: latest.txHash },
          );
        }
      }
    } else if (initial.status !== 'submitted' && initial.status !== 'reorged') {
      throw new ReconciliationRequiredError(
        `Replacement requires 'submitted', 'reorged', or verified-absent 'unknown' status; current='${initial.status}'`,
      );
    }

    if (
      params.newMaxFeePerGasWei <= initial.feePolicy.maxFeePerGasWei &&
      params.newMaxPriorityFeePerGasWei <= initial.feePolicy.maxPriorityFeePerGasWei
    ) {
      throw new ApprovalPolicyError(
        'Replacement fee must strictly exceed current fee policy to replace pending transaction',
      );
    }

    const activeLease = await this.nonceCoordinator.getActiveLease(
      this.db,
      params.tenantId,
      params.paymentIntentId,
    );
    if (!activeLease) {
      throw new ReconciliationRequiredError(
        `No active nonce lease found for PaymentIntent ${params.paymentIntentId}`,
      );
    }

    const calldata = normalizeHexBytes(
      encodeFunctionData({
        abi: ERC20_TRANSFER_ABI,
        functionName: 'transfer',
        args: [getAddress(initial.recipient), initial.amount],
      }),
    );

    const signed = await this.signer.signTransaction({
      tenantId: initial.tenantId,
      paymentIntentId: initial.id,
      signerKeyId: wallet.signerKeyId,
      signerAddress: wallet.address,
      chainId: initial.chainId,
      to: initial.tokenAddress,
      data: calldata,
      value: 0n,
      nonce: activeLease.nonce,
      gasLimit: initial.feePolicy.gasLimit,
      maxFeePerGas: params.newMaxFeePerGasWei,
      maxPriorityFeePerGas: params.newMaxPriorityFeePerGasWei,
      approvalPayloadDigest: initial.approvedDigest ?? initial.payloadDigest,
    });

    await verifySignedErc20TransferTransaction({
      signedRawTx: signed.signedRawTransaction,
      expectedTxHash: signed.transactionHash,
      expectedSignerAddress: wallet.address,
      expectedChainId: initial.chainId,
      expectedNonce: activeLease.nonce,
      expectedTokenAddress: initial.tokenAddress,
      expectedRecipient: initial.recipient,
      expectedAmount: initial.amount,
      expectedGasLimit: initial.feePolicy.gasLimit,
      expectedMaxFeePerGasWei: params.newMaxFeePerGasWei,
      expectedMaxPriorityFeePerGasWei: params.newMaxPriorityFeePerGasWei,
      metadataSignerAddress: signed.signerAddress,
      metadataChainId: signed.chainId,
      metadataNonce: signed.nonce,
    });

    const persisted = await this.db.transaction(async (tx) => {
      const intentRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [params.tenantId, params.paymentIntentId],
      );
      const lockedIntent = mapPaymentIntentRow(intentRes.rows[0] as never);

      await tx.query(
        `UPDATE signing_requests SET status = 'superseded'
         WHERE tenant_id = $1 AND payment_intent_id = $2 AND status = 'signed'`,
        [params.tenantId, params.paymentIntentId],
      );

      await tx.query(
        `UPDATE broadcast_attempts SET status = 'replaced', updated_at = NOW()
         WHERE tenant_id = $1 AND payment_intent_id = $2
           AND status IN ('persisted_before_broadcast', 'broadcasted', 'uncertain_timeout', 'dropped')`,
        [params.tenantId, params.paymentIntentId],
      );

      const attemptCountRes = await tx.query<{ max_num: unknown }>(
        `SELECT COALESCE(MAX(attempt_number), 0) AS max_num FROM broadcast_attempts
         WHERE tenant_id = $1 AND payment_intent_id = $2`,
        [params.tenantId, params.paymentIntentId],
      );
      const nextAttemptNumber = rowInt(attemptCountRes.rows[0]?.max_num ?? 0, 'max_num') + 1;

      const signingId = `sr_${randomUUID()}`;
      const srRes = await tx.query<SigningRequestRow>(
        `INSERT INTO signing_requests (
          id, tenant_id, payment_intent_id, signer_address, chain_id, nonce,
          payload_digest, tx_hash, signed_raw_tx, signed_tx_digest, signer_key_id, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'signed')
        RETURNING *`,
        [
          signingId,
          lockedIntent.tenantId,
          lockedIntent.id,
          wallet.address,
          lockedIntent.chainId,
          signed.nonce.toString(),
          lockedIntent.payloadDigest,
          signed.transactionHash,
          signed.signedRawTransaction,
          computeHexDigest(signed.signedRawTransaction),
          signed.signerKeyId,
        ],
      );

      const attemptId = `ba_${randomUUID()}`;
      const baRes = await tx.query<BroadcastAttemptRow>(
        `INSERT INTO broadcast_attempts (
          id, tenant_id, payment_intent_id, signing_request_id, attempt_number,
          tx_hash, nonce, max_fee_per_gas, max_priority_fee_per_gas, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'persisted_before_broadcast')
        RETURNING *`,
        [
          attemptId,
          lockedIntent.tenantId,
          lockedIntent.id,
          signingId,
          nextAttemptNumber,
          signed.transactionHash,
          signed.nonce.toString(),
          params.newMaxFeePerGasWei.toString(),
          params.newMaxPriorityFeePerGasWei.toString(),
        ],
      );

      await this.appendOutbox(tx, lockedIntent.tenantId, lockedIntent.id, 'payment_intent.replacement_signed', {
        paymentIntentId: lockedIntent.id,
        attemptNumber: nextAttemptNumber,
        nonce: signed.nonce.toString(),
        txHash: signed.transactionHash,
      });

      return {
        intent: lockedIntent,
        signingRequest: mapSigningRequestRow(srRes.rows[0]!),
        broadcastAttempt: mapBroadcastAttemptRow(baRes.rows[0]!),
      };
    });

    return this.broadcastPersistedAttempt({
      ...persisted,
      expectedSignerAddress: wallet.address,
    });
  }

  public async listSigningRequests(tenantId: string, paymentIntentId: string): Promise<SigningRequest[]> {
    const res = await this.db.query<SigningRequestRow>(
      `SELECT * FROM signing_requests
       WHERE tenant_id = $1 AND payment_intent_id = $2
       ORDER BY created_at ASC`,
      [tenantId, paymentIntentId],
    );
    return res.rows.map(mapSigningRequestRow);
  }

  public async listBroadcastAttempts(
    tenantId: string,
    paymentIntentId: string,
    exec: QueryExecutor = this.db,
  ): Promise<BroadcastAttempt[]> {
    const res = await exec.query<BroadcastAttemptRow>(
      `SELECT * FROM broadcast_attempts
       WHERE tenant_id = $1 AND payment_intent_id = $2
       ORDER BY attempt_number ASC`,
      [tenantId, paymentIntentId],
    );
    return res.rows.map(mapBroadcastAttemptRow);
  }

  private async persistSignedAttemptBeforeBroadcast(params: {
    intentId: string;
    tenantId: string;
    signerAddress: EvmAddress;
    chainId: number;
    nonce: bigint;
    payloadDigest: string;
    txHash: TxHash;
    signedRawTx: HexBytes;
    signerKeyId: string;
    maxFeePerGasWei: bigint;
    maxPriorityFeePerGasWei: bigint;
  }): Promise<{
    intent: PaymentIntent;
    signingRequest: SigningRequest;
    broadcastAttempt: BroadcastAttempt;
  }> {
    return this.db.transaction(async (tx) => {
      const intentRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [params.tenantId, params.intentId],
      );
      const current = mapPaymentIntentRow(intentRes.rows[0] as never);
      assertValidPaymentTransition(current.status, 'signed');

      const signingId = `sr_${randomUUID()}`;
      const srRes = await tx.query<SigningRequestRow>(
        `INSERT INTO signing_requests (
          id, tenant_id, payment_intent_id, signer_address, chain_id, nonce,
          payload_digest, tx_hash, signed_raw_tx, signed_tx_digest, signer_key_id, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'signed')
        RETURNING *`,
        [
          signingId,
          params.tenantId,
          params.intentId,
          params.signerAddress,
          params.chainId,
          params.nonce.toString(),
          params.payloadDigest,
          params.txHash,
          params.signedRawTx,
          computeHexDigest(params.signedRawTx),
          params.signerKeyId,
        ],
      );

      const attemptCountRes = await tx.query<{ max_num: unknown }>(
        `SELECT COALESCE(MAX(attempt_number), 0) AS max_num FROM broadcast_attempts
         WHERE tenant_id = $1 AND payment_intent_id = $2`,
        [params.tenantId, params.intentId],
      );
      const attemptNumber = rowInt(attemptCountRes.rows[0]?.max_num ?? 0, 'max_num') + 1;

      const attemptId = `ba_${randomUUID()}`;
      const baRes = await tx.query<BroadcastAttemptRow>(
        `INSERT INTO broadcast_attempts (
          id, tenant_id, payment_intent_id, signing_request_id, attempt_number,
          tx_hash, nonce, max_fee_per_gas, max_priority_fee_per_gas, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'persisted_before_broadcast')
        RETURNING *`,
        [
          attemptId,
          params.tenantId,
          params.intentId,
          signingId,
          attemptNumber,
          params.txHash,
          params.nonce.toString(),
          params.maxFeePerGasWei.toString(),
          params.maxPriorityFeePerGasWei.toString(),
        ],
      );

      const updatedIntentRes = await tx.query<Record<string, unknown>>(
        `UPDATE payment_intents
         SET status = 'signed', version = version + 1, updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [params.tenantId, params.intentId],
      );

      await this.appendOutbox(tx, params.tenantId, params.intentId, 'payment_intent.signed', {
        paymentIntentId: params.intentId,
        signingRequestId: signingId,
        broadcastAttemptId: attemptId,
        txHash: params.txHash,
        nonce: params.nonce.toString(),
      });

      return {
        intent: mapPaymentIntentRow(updatedIntentRes.rows[0] as never),
        signingRequest: mapSigningRequestRow(srRes.rows[0]!),
        broadcastAttempt: mapBroadcastAttemptRow(baRes.rows[0]!),
      };
    });
  }

  private async broadcastPersistedAttempt(params: {
    intent: PaymentIntent;
    signingRequest: SigningRequest;
    broadcastAttempt: BroadcastAttempt;
    expectedSignerAddress: EvmAddress;
    allowClaimFromBroadcasting?: boolean;
    assertExecutionActive?: () => Promise<void>;
  }): Promise<SubmitPaymentResult> {
    // Independently validate persisted signed transaction bytes BEFORE claiming or broadcasting.
    await verifySignedErc20TransferTransaction({
      signedRawTx: params.signingRequest.signedRawTx,
      expectedTxHash: params.signingRequest.txHash,
      expectedSignerAddress: params.expectedSignerAddress,
      expectedChainId: params.intent.chainId,
      expectedNonce: params.broadcastAttempt.nonce,
      expectedTokenAddress: params.intent.tokenAddress,
      expectedRecipient: params.intent.recipient,
      expectedAmount: params.intent.amount,
      expectedGasLimit: params.intent.feePolicy.gasLimit,
      expectedMaxFeePerGasWei: params.broadcastAttempt.maxFeePerGasWei,
      expectedMaxPriorityFeePerGasWei: params.broadcastAttempt.maxPriorityFeePerGasWei,
    });

    if (params.assertExecutionActive) {
      await params.assertExecutionActive();
    }

    const claimRes = await this.db.transaction(async (tx) => {
      const claimStatuses = params.allowClaimFromBroadcasting
        ? `('persisted_before_broadcast', 'broadcasting')`
        : `('persisted_before_broadcast')`;
      const claimed = await tx.query<BroadcastAttemptRow>(
        `UPDATE broadcast_attempts
         SET status = 'broadcasting', updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2 AND status IN ${claimStatuses}
         RETURNING *`,
        [params.intent.tenantId, params.broadcastAttempt.id],
      );
      if (claimed.rows[0]) {
        return { claimed: true as const, attempt: mapBroadcastAttemptRow(claimed.rows[0]) };
      }
      const intentRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2`,
        [params.intent.tenantId, params.intent.id],
      );
      const attemptRes = await tx.query<BroadcastAttemptRow>(
        `SELECT * FROM broadcast_attempts WHERE tenant_id = $1 AND id = $2`,
        [params.intent.tenantId, params.broadcastAttempt.id],
      );
      return {
        claimed: false as const,
        intent: mapPaymentIntentRow(intentRes.rows[0] as never),
        attempt: attemptRes.rows[0] ? mapBroadcastAttemptRow(attemptRes.rows[0]) : params.broadcastAttempt,
      };
    });

    if (!claimRes.claimed) {
      const alreadyDone =
        claimRes.intent.status === 'submitted' ||
        claimRes.intent.status === 'included' ||
        claimRes.intent.status === 'finalized';
      return {
        disposition: alreadyDone ? 'already_submitted' : 'already_in_flight',
        replayed: true,
        requiresReconciliation: claimRes.intent.status === 'unknown',
        intent: claimRes.intent,
        signingRequest: params.signingRequest,
        broadcastAttempt: claimRes.attempt,
      };
    }

    try {
      if (params.assertExecutionActive) {
        await params.assertExecutionActive();
      }
      const returnedHash = await this.rpc.sendRawTransaction(params.signingRequest.signedRawTx);
      if (returnedHash !== params.signingRequest.txHash) {
        throw new SignerBoundaryError(
          `RPC returned txHash ${returnedHash} which differs from persisted ${params.signingRequest.txHash}`,
        );
      }

      if (this.afterRpcAcceptBeforeDbHook) {
        await this.afterRpcAcceptBeforeDbHook({
          intent: params.intent,
          signingRequest: params.signingRequest,
          broadcastAttempt: claimRes.attempt,
          acceptedTxHash: returnedHash,
        });
      }

      return this.recordBroadcastAccepted({
        intent: params.intent,
        signingRequest: params.signingRequest,
        broadcastAttempt: claimRes.attempt,
        replayed: false,
      });
    } catch (err) {
      if (err instanceof BroadcastTimeoutError || err instanceof ExternalRpcError) {
        const updated = await this.db.transaction(async (tx) => {
          const intentRes = await tx.query<Record<string, unknown>>(
            `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
            [params.intent.tenantId, params.intent.id],
          );
          const locked = mapPaymentIntentRow(intentRes.rows[0] as never);
          assertValidPaymentTransition(locked.status, 'unknown');

          const baRes = await tx.query<BroadcastAttemptRow>(
            `UPDATE broadcast_attempts
             SET status = 'uncertain_timeout',
                 rpc_error_code = $1,
                 rpc_error_message = $2,
                 updated_at = NOW()
             WHERE tenant_id = $3 AND id = $4
             RETURNING *`,
            [err.code, err.message, locked.tenantId, params.broadcastAttempt.id],
          );

          const piRes = await tx.query<Record<string, unknown>>(
            `UPDATE payment_intents
             SET status = 'unknown', version = version + 1, updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2
             RETURNING *`,
            [locked.tenantId, locked.id],
          );

          await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.broadcast_uncertain', {
            paymentIntentId: locked.id,
            broadcastAttemptId: params.broadcastAttempt.id,
            txHash: params.signingRequest.txHash,
            nonce: params.signingRequest.nonce.toString(),
            errorCode: err.code,
            errorMessage: err.message,
          });

          return {
            intent: mapPaymentIntentRow(piRes.rows[0] as never),
            broadcastAttempt: mapBroadcastAttemptRow(baRes.rows[0]!),
          };
        });

        return {
          disposition: 'broadcast_uncertain',
          replayed: false,
          requiresReconciliation: true,
          intent: updated.intent,
          signingRequest: params.signingRequest,
          broadcastAttempt: updated.broadcastAttempt,
          errorCode: err.code,
        };
      }
      throw err;
    }
  }

  private async recordBroadcastAccepted(params: {
    intent: PaymentIntent;
    signingRequest: SigningRequest;
    broadcastAttempt: BroadcastAttempt;
    replayed: boolean;
  }): Promise<SubmitPaymentResult> {
    const updated = await this.db.transaction(async (tx) => {
      const intentRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [params.intent.tenantId, params.intent.id],
      );
      const locked = mapPaymentIntentRow(intentRes.rows[0] as never);

      const baRes = await tx.query<BroadcastAttemptRow>(
        `UPDATE broadcast_attempts
         SET status = 'broadcasted', updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [locked.tenantId, params.broadcastAttempt.id],
      );

      let nextIntent = locked;
      if (locked.status === 'signed' || locked.status === 'submitted' || locked.status === 'reorged') {
        assertValidPaymentTransition(locked.status, 'submitted');
        const piRes = await tx.query<Record<string, unknown>>(
          `UPDATE payment_intents
           SET status = 'submitted', version = version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [locked.tenantId, locked.id],
        );
        nextIntent = mapPaymentIntentRow(piRes.rows[0] as never);
        await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.submitted', {
          paymentIntentId: locked.id,
          broadcastAttemptId: params.broadcastAttempt.id,
          txHash: params.signingRequest.txHash,
          nonce: params.signingRequest.nonce.toString(),
        });
      }

      return {
        intent: nextIntent,
        broadcastAttempt: mapBroadcastAttemptRow(baRes.rows[0]!),
      };
    });

    return {
      disposition: 'submitted',
      replayed: params.replayed,
      requiresReconciliation: false,
      intent: updated.intent,
      signingRequest: params.signingRequest,
      broadcastAttempt: updated.broadcastAttempt,
    };
  }

  private async getLatestBroadcastAttempt(
    exec: QueryExecutor,
    tenantId: string,
    paymentIntentId: string,
  ): Promise<BroadcastAttempt | null> {
    const res = await exec.query<BroadcastAttemptRow>(
      `SELECT * FROM broadcast_attempts
       WHERE tenant_id = $1 AND payment_intent_id = $2
       ORDER BY attempt_number DESC
       LIMIT 1`,
      [tenantId, paymentIntentId],
    );
    return res.rows[0] ? mapBroadcastAttemptRow(res.rows[0]) : null;
  }

  private async getSigningRequestById(
    exec: QueryExecutor,
    tenantId: string,
    signingRequestId: string,
  ): Promise<SigningRequest | null> {
    const res = await exec.query<SigningRequestRow>(
      `SELECT * FROM signing_requests WHERE tenant_id = $1 AND id = $2`,
      [tenantId, signingRequestId],
    );
    return res.rows[0] ? mapSigningRequestRow(res.rows[0]) : null;
  }

  private async getActiveSigningRequestForIntent(
    exec: QueryExecutor,
    tenantId: string,
    paymentIntentId: string,
  ): Promise<SigningRequest | null> {
    const res = await exec.query<SigningRequestRow>(
      `SELECT * FROM signing_requests
       WHERE tenant_id = $1 AND payment_intent_id = $2 AND status = 'signed'
       ORDER BY created_at DESC
       LIMIT 1`,
      [tenantId, paymentIntentId],
    );
    return res.rows[0] ? mapSigningRequestRow(res.rows[0]) : null;
  }

  private async appendOutbox(
    tx: DatabaseTransaction,
    tenantId: string,
    paymentIntentId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
       VALUES ($1, $2, 'payment_intent', $3, $4, $5::jsonb)`,
      [`evt_${randomUUID()}`, tenantId, paymentIntentId, eventType, JSON.stringify(payload)],
    );
  }
}
