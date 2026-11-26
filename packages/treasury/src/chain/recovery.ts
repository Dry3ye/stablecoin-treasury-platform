import { randomUUID } from 'node:crypto';
import { decodeEventLog, parseAbi } from 'viem';
import {
  ReconciliationRequiredError,
  assertValidPaymentTransition,
  normalizeEvmAddress,
  type BroadcastAttempt,
  type EvmRpcAdapter,
  type OnChainReceipt,
  type PaymentIntent,
  type SigningRequest,
} from '@stp/contracts';
import type { DatabaseClient, DatabaseTransaction } from '../db/types.js';
import { LedgerService } from '../ledger/ledger-service.js';
import { PaymentIntentService, mapPaymentIntentRow } from '../payments/payment-service.js';
import { NonceCoordinator } from '../signer/nonce-coordinator.js';
import {
  mapBroadcastAttemptRow,
  mapSigningRequestRow,
} from './broadcaster.js';
import { verifySignedErc20TransferTransaction } from './tx-verification.js';

const ERC20_TRANSFER_EVENT_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

export type RecoveryOutcome =
  | 'already_terminal'
  | 'reconciled_included_provisional'
  | 'reconciled_finalized'
  | 'reconciled_reverted_failed'
  | 'reconciled_pending_in_mempool'
  | 'rebroadcasted_exact_signed_tx'
  | 'rebroadcast_still_uncertain'
  | 'reorg_detected_compensated';

export interface ReconcileResult {
  readonly outcome: RecoveryOutcome;
  readonly intent: PaymentIntent;
  readonly winningAttempt: BroadcastAttempt | null;
  readonly confirmations?: number;
}

export class BroadcastRecoveryService {
  constructor(
    private readonly db: DatabaseClient,
    private readonly paymentService: PaymentIntentService,
    private readonly ledgerService: LedgerService,
    private readonly nonceCoordinator: NonceCoordinator,
    private readonly rpc: EvmRpcAdapter,
  ) {}

  public async reconcilePaymentIntent(params: {
    tenantId: string;
    paymentIntentId: string;
    assertExecutionActive?: () => Promise<void>;
  }): Promise<ReconcileResult> {
    const intent = await this.paymentService.getPaymentIntent(params.tenantId, params.paymentIntentId);
    if (
      intent.status === 'finalized' ||
      intent.status === 'failed' ||
      intent.status === 'rejected' ||
      intent.status === 'expired'
    ) {
      return {
        outcome: 'already_terminal',
        intent,
        winningAttempt: null,
      };
    }

    const wallet = await this.paymentService.getWallet(params.tenantId, intent.walletId);
    const asset = await this.paymentService.getSupportedAsset(
      params.tenantId,
      intent.chainId,
      intent.tokenAddress,
    );

    const attempts = await this.loadAttemptsDescending(params.tenantId, params.paymentIntentId);
    if (attempts.length === 0) {
      throw new ReconciliationRequiredError(
        `PaymentIntent ${intent.id} in state '${intent.status}' has no persisted broadcast attempts`,
      );
    }

    // 1. Check whether ANY attempt for this intent already has an on-chain receipt (even an earlier attempt after a replacement race).
    for (const attempt of attempts) {
      const receipt = await this.rpc.getTransactionReceipt(attempt.txHash);
      if (receipt) {
        if (params.assertExecutionActive) {
          await params.assertExecutionActive();
        }
        return this.reconcileWithReceipt({
          intent,
          walletAddress: wallet.address,
          finalityConfirmations: asset.finalityConfirmations,
          attempt,
          receipt,
        });
      }
    }

    // 2. If intent was provisionally 'included' and receipt vanished, a chain reorg occurred!
    if (intent.status === 'included') {
      if (params.assertExecutionActive) {
        await params.assertExecutionActive();
      }
      const includedAttempt = attempts.find((a) => a.status === 'included') ?? attempts[0]!;
      return this.handleReorg({
        intent,
        attempt: includedAttempt,
      });
    }

    // 3. No receipt exists; inspect mempool & signer nonce for the latest attempt.
    const latest = attempts[0]!;
    const pendingTx = await this.rpc.getTransactionByHash(latest.txHash);
    if (pendingTx) {
      if (params.assertExecutionActive) {
        await params.assertExecutionActive();
      }
      const updated = await this.db.transaction(async (tx) => {
        const lockedRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [intent.tenantId, intent.id],
        );
        const locked = mapPaymentIntentRow(lockedRes.rows[0] as never);

        const baRes = await tx.query<Record<string, unknown>>(
          `UPDATE broadcast_attempts SET status = 'broadcasted', updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2 RETURNING *`,
          [locked.tenantId, latest.id],
        );

        let nextIntent = locked;
        if (locked.status === 'unknown' || locked.status === 'signed' || locked.status === 'reorged') {
          assertValidPaymentTransition(locked.status, 'submitted');
          const piRes = await tx.query<Record<string, unknown>>(
            `UPDATE payment_intents
             SET status = 'submitted', version = version + 1, updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2 RETURNING *`,
            [locked.tenantId, locked.id],
          );
          nextIntent = mapPaymentIntentRow(piRes.rows[0] as never);
          await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.reconciled_pending', {
            paymentIntentId: locked.id,
            txHash: latest.txHash,
            nonce: latest.nonce.toString(),
          });
        }

        return {
          intent: nextIntent,
          attempt: mapBroadcastAttemptRow(baRes.rows[0] as never),
        };
      });

      return {
        outcome: 'reconciled_pending_in_mempool',
        intent: updated.intent,
        winningAttempt: updated.attempt,
      };
    }

    // 4. Tx is neither mined nor in mempool. Verify signer nonce BEFORE safely re-broadcasting exact persisted signed tx!
    const onChainLatestNonce = await this.rpc.getTransactionCount(wallet.address, 'latest');
    if (onChainLatestNonce > latest.nonce) {
      await this.db.query(
        `UPDATE broadcast_attempts SET status = 'dropped', updated_at = NOW() WHERE tenant_id = $1 AND id = $2`,
        [intent.tenantId, latest.id],
      );
      throw new ReconciliationRequiredError(
        `Persisted tx ${latest.txHash} (nonce ${latest.nonce.toString()}) is missing from chain/mempool while on-chain nonce is already ${onChainLatestNonce.toString()}`,
        {
          paymentIntentId: intent.id,
          txHash: latest.txHash,
          attemptNonce: latest.nonce.toString(),
          onChainLatestNonce: onChainLatestNonce.toString(),
        },
      );
    }

    const signingRequest = await this.loadSigningRequest(intent.tenantId, latest.signingRequestId);
    await verifySignedErc20TransferTransaction({
      signedRawTx: signingRequest.signedRawTx,
      expectedTxHash: latest.txHash,
      expectedSignerAddress: wallet.address,
      expectedChainId: intent.chainId,
      expectedNonce: latest.nonce,
      expectedTokenAddress: intent.tokenAddress,
      expectedRecipient: intent.recipient,
      expectedAmount: intent.amount,
      expectedGasLimit: intent.feePolicy.gasLimit,
      expectedMaxFeePerGasWei: latest.maxFeePerGasWei,
      expectedMaxPriorityFeePerGasWei: latest.maxPriorityFeePerGasWei,
    });

    if (params.assertExecutionActive) {
      await params.assertExecutionActive();
    }

    try {
      const rebroadcastedHash = await this.rpc.sendRawTransaction(signingRequest.signedRawTx);
      if (rebroadcastedHash !== latest.txHash) {
        throw new ReconciliationRequiredError(
          `Rebroadcast returned unexpected txHash ${rebroadcastedHash} != ${latest.txHash}`,
        );
      }
    } catch (err) {
      await this.db.query(
        `UPDATE broadcast_attempts
         SET rpc_error_code = $1, rpc_error_message = $2, updated_at = NOW()
         WHERE tenant_id = $3 AND id = $4`,
        [
          err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'REBROADCAST_ERROR',
          err instanceof Error ? err.message : String(err),
          intent.tenantId,
          latest.id,
        ],
      );
      const latestIntent = await this.paymentService.getPaymentIntent(intent.tenantId, intent.id);
      return {
        outcome: 'rebroadcast_still_uncertain',
        intent: latestIntent,
        winningAttempt: latest,
      };
    }

    // Re-broadcast succeeded! Update to submitted/broadcasted, then check if immediately mined (auto-mine).
    await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [intent.tenantId, intent.id],
      );
      const locked = mapPaymentIntentRow(lockedRes.rows[0] as never);
      await tx.query(
        `UPDATE broadcast_attempts SET status = 'broadcasted', updated_at = NOW() WHERE tenant_id = $1 AND id = $2`,
        [locked.tenantId, latest.id],
      );
      if (locked.status === 'unknown' || locked.status === 'signed' || locked.status === 'reorged') {
        assertValidPaymentTransition(locked.status, 'submitted');
        await tx.query(
          `UPDATE payment_intents
           SET status = 'submitted', version = version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2`,
          [locked.tenantId, locked.id],
        );
        await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.rebroadcasted', {
          paymentIntentId: locked.id,
          txHash: latest.txHash,
          nonce: latest.nonce.toString(),
        });
      }
    });

    const immediateReceipt = await this.rpc.getTransactionReceipt(latest.txHash);
    if (immediateReceipt) {
      const refreshedIntent = await this.paymentService.getPaymentIntent(intent.tenantId, intent.id);
      return this.reconcileWithReceipt({
        intent: refreshedIntent,
        walletAddress: wallet.address,
        finalityConfirmations: asset.finalityConfirmations,
        attempt: latest,
        receipt: immediateReceipt,
      });
    }

    const refreshedIntent = await this.paymentService.getPaymentIntent(intent.tenantId, intent.id);
    const refreshedAttempts = await this.loadAttemptsDescending(intent.tenantId, intent.id);
    return {
      outcome: 'rebroadcasted_exact_signed_tx',
      intent: refreshedIntent,
      winningAttempt: refreshedAttempts[0] ?? latest,
    };
  }

  private async reconcileWithReceipt(params: {
    intent: PaymentIntent;
    walletAddress: string;
    finalityConfirmations: number;
    attempt: BroadcastAttempt;
    receipt: OnChainReceipt;
  }): Promise<ReconcileResult> {
    const currentBlock = await this.rpc.getBlockNumber();
    const confirmations = Number(currentBlock - params.receipt.blockNumber) + 1;

    if (params.receipt.status === 'reverted') {
      const result = await this.db.transaction(async (tx) => {
        const lockedRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [params.intent.tenantId, params.intent.id],
        );
        const locked = mapPaymentIntentRow(lockedRes.rows[0] as never);

        await this.reverseExistingProvisionalIfNeeded(tx, locked);
        await this.nonceCoordinator.confirmNonceLease(tx, locked.tenantId, locked.id);

        const baRes = await tx.query<Record<string, unknown>>(
          `UPDATE broadcast_attempts
           SET status = 'reverted',
               block_number = $1,
               block_hash = $2,
               gas_used = $3,
               updated_at = NOW()
           WHERE tenant_id = $4 AND id = $5
           RETURNING *`,
          [
            params.receipt.blockNumber.toString(),
            params.receipt.blockHash,
            params.receipt.gasUsed.toString(),
            locked.tenantId,
            params.attempt.id,
          ],
        );

        assertValidPaymentTransition(locked.status, 'failed');
        const piRes = await tx.query<Record<string, unknown>>(
          `UPDATE payment_intents
           SET status = 'failed', version = version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2
           RETURNING *`,
          [locked.tenantId, locked.id],
        );

        await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.failed', {
          paymentIntentId: locked.id,
          txHash: params.attempt.txHash,
          reason: 'onchain_reverted',
        });

        return {
          intent: mapPaymentIntentRow(piRes.rows[0] as never),
          attempt: mapBroadcastAttemptRow(baRes.rows[0] as never),
        };
      });

      return {
        outcome: 'reconciled_reverted_failed',
        intent: result.intent,
        winningAttempt: result.attempt,
        confirmations,
      };
    }

    // Verify expected ERC-20 Transfer log before posting financial settlement entries.
    this.assertMatchingTransferLog(params.intent, params.walletAddress, params.receipt);

    // Check if an already-included attempt actually moved to a different blockHash (reorg!)
    if (
      params.intent.status === 'included' &&
      params.attempt.blockHash &&
      params.attempt.blockHash !== params.receipt.blockHash
    ) {
      await this.handleReorg({ intent: params.intent, attempt: params.attempt });
    }

    if (confirmations < params.finalityConfirmations) {
      const res = await this.db.transaction(async (tx) => {
        const lockedRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [params.intent.tenantId, params.intent.id],
        );
        const locked = mapPaymentIntentRow(lockedRes.rows[0] as never);

        const accounts = await this.ledgerService.ensureStandardWalletAccounts(
          {
            tenantId: locked.tenantId,
            walletId: locked.walletId,
            chainId: locked.chainId,
            tokenAddress: locked.tokenAddress,
          },
          tx,
        );

        await this.ledgerService.postJournalEntry(
          {
            tenantId: locked.tenantId,
            chainId: locked.chainId,
            tokenAddress: locked.tokenAddress,
            postingTier: 'provisional',
            referenceType: 'payment_intent',
            referenceId: locked.id,
            description: `Provisional outbound inclusion for ${locked.id} (${params.attempt.txHash} @ ${params.receipt.blockHash})`,
            idempotencyKey: `provisional-include:${locked.id}:${params.attempt.txHash}:${params.receipt.blockHash}`,
            lines: [
              {
                accountId: accounts.provisionalClearingAccount.id,
                chainId: locked.chainId,
                tokenAddress: locked.tokenAddress,
                side: 'debit',
                amount: locked.amount,
              },
              {
                accountId: accounts.walletAssetAccount.id,
                chainId: locked.chainId,
                tokenAddress: locked.tokenAddress,
                side: 'credit',
                amount: locked.amount,
              },
            ],
          },
          tx,
        );

        await tx.query(
          `UPDATE broadcast_attempts
           SET status = 'replaced', updated_at = NOW()
           WHERE tenant_id = $1 AND payment_intent_id = $2 AND id <> $3
             AND status NOT IN ('replaced', 'dropped', 'reverted', 'finalized')`,
          [locked.tenantId, locked.id, params.attempt.id],
        );

        const baRes = await tx.query<Record<string, unknown>>(
          `UPDATE broadcast_attempts
           SET status = 'included',
               block_number = $1,
               block_hash = $2,
               gas_used = $3,
               updated_at = NOW()
           WHERE tenant_id = $4 AND id = $5
           RETURNING *`,
          [
            params.receipt.blockNumber.toString(),
            params.receipt.blockHash,
            params.receipt.gasUsed.toString(),
            locked.tenantId,
            params.attempt.id,
          ],
        );

        let updatedIntent = locked;
        if (locked.status === 'signed') {
          assertValidPaymentTransition('signed', 'submitted');
          assertValidPaymentTransition('submitted', 'included');
          const piRes = await tx.query<Record<string, unknown>>(
            `UPDATE payment_intents
             SET status = 'included', version = version + 1, updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2
             RETURNING *`,
            [locked.tenantId, locked.id],
          );
          updatedIntent = mapPaymentIntentRow(piRes.rows[0] as never);
          await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.included', {
            paymentIntentId: locked.id,
            txHash: params.attempt.txHash,
            blockNumber: params.receipt.blockNumber.toString(),
            confirmations,
          });
        } else if (locked.status !== 'included') {
          assertValidPaymentTransition(locked.status, 'included');
          const piRes = await tx.query<Record<string, unknown>>(
            `UPDATE payment_intents
             SET status = 'included', version = version + 1, updated_at = NOW()
             WHERE tenant_id = $1 AND id = $2
             RETURNING *`,
            [locked.tenantId, locked.id],
          );
          updatedIntent = mapPaymentIntentRow(piRes.rows[0] as never);
          await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.included', {
            paymentIntentId: locked.id,
            txHash: params.attempt.txHash,
            blockNumber: params.receipt.blockNumber.toString(),
            confirmations,
          });
        }

        return {
          intent: updatedIntent,
          attempt: mapBroadcastAttemptRow(baRes.rows[0] as never),
        };
      });

      return {
        outcome: 'reconciled_included_provisional',
        intent: res.intent,
        winningAttempt: res.attempt,
        confirmations,
      };
    }

    // Reached finality threshold!
    const res = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [params.intent.tenantId, params.intent.id],
      );
      const locked = mapPaymentIntentRow(lockedRes.rows[0] as never);

      if (locked.status === 'signed') {
        assertValidPaymentTransition('signed', 'submitted');
        assertValidPaymentTransition('submitted', 'included');
        await tx.query(
          `UPDATE payment_intents
           SET status = 'included', version = version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2`,
          [locked.tenantId, locked.id],
        );
        await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.included', {
          paymentIntentId: locked.id,
          txHash: params.attempt.txHash,
          blockNumber: params.receipt.blockNumber.toString(),
          confirmations,
        });
      } else if (locked.status === 'submitted' || locked.status === 'reorged') {
        assertValidPaymentTransition(locked.status, 'included');
        await tx.query(
          `UPDATE payment_intents
           SET status = 'included', version = version + 1, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2`,
          [locked.tenantId, locked.id],
        );
        await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.included', {
          paymentIntentId: locked.id,
          txHash: params.attempt.txHash,
          blockNumber: params.receipt.blockNumber.toString(),
          confirmations,
        });
      } else {
        assertValidPaymentTransition(locked.status, 'finalized');
      }

      const accounts = await this.ledgerService.ensureStandardWalletAccounts(
        {
          tenantId: locked.tenantId,
          walletId: locked.walletId,
          chainId: locked.chainId,
          tokenAddress: locked.tokenAddress,
        },
        tx,
      );

      // Compensate any earlier provisional hold cleanly before posting finalized settlement.
      await this.reverseExistingProvisionalIfNeeded(tx, locked);

      await this.ledgerService.postJournalEntry(
        {
          tenantId: locked.tenantId,
          chainId: locked.chainId,
          tokenAddress: locked.tokenAddress,
          postingTier: 'finalized',
          referenceType: 'payment_intent',
          referenceId: locked.id,
          description: `Finalized payout settlement for ${locked.id} (${params.attempt.txHash})`,
          idempotencyKey: `finalized-settlement:${locked.id}:${params.attempt.txHash}`,
          lines: [
            {
              accountId: accounts.settledPaymentsAccount.id,
              chainId: locked.chainId,
              tokenAddress: locked.tokenAddress,
              side: 'debit',
              amount: locked.amount,
            },
            {
              accountId: accounts.walletAssetAccount.id,
              chainId: locked.chainId,
              tokenAddress: locked.tokenAddress,
              side: 'credit',
              amount: locked.amount,
            },
          ],
        },
        tx,
      );

      await this.nonceCoordinator.confirmNonceLease(tx, locked.tenantId, locked.id);

      await tx.query(
        `UPDATE broadcast_attempts
         SET status = 'replaced', updated_at = NOW()
         WHERE tenant_id = $1 AND payment_intent_id = $2 AND id <> $3
           AND status NOT IN ('replaced', 'dropped', 'reverted', 'finalized')`,
        [locked.tenantId, locked.id, params.attempt.id],
      );

      const baRes = await tx.query<Record<string, unknown>>(
        `UPDATE broadcast_attempts
         SET status = 'finalized',
             block_number = $1,
             block_hash = $2,
             gas_used = $3,
             updated_at = NOW()
         WHERE tenant_id = $4 AND id = $5
         RETURNING *`,
        [
          params.receipt.blockNumber.toString(),
          params.receipt.blockHash,
          params.receipt.gasUsed.toString(),
          locked.tenantId,
          params.attempt.id,
        ],
      );

      const piRes = await tx.query<Record<string, unknown>>(
        `UPDATE payment_intents
         SET status = 'finalized', version = version + 1, updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [locked.tenantId, locked.id],
      );

      await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.finalized', {
        paymentIntentId: locked.id,
        txHash: params.attempt.txHash,
        blockNumber: params.receipt.blockNumber.toString(),
        confirmations,
      });

      return {
        intent: mapPaymentIntentRow(piRes.rows[0] as never),
        attempt: mapBroadcastAttemptRow(baRes.rows[0] as never),
      };
    });

    return {
      outcome: 'reconciled_finalized',
      intent: res.intent,
      winningAttempt: res.attempt,
      confirmations,
    };
  }

  private async handleReorg(params: {
    intent: PaymentIntent;
    attempt: BroadcastAttempt;
  }): Promise<ReconcileResult> {
    const res = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM payment_intents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [params.intent.tenantId, params.intent.id],
      );
      const locked = mapPaymentIntentRow(lockedRes.rows[0] as never);
      assertValidPaymentTransition(locked.status, 'reorged');

      await this.reverseExistingProvisionalIfNeeded(tx, locked);

      const baRes = await tx.query<Record<string, unknown>>(
        `UPDATE broadcast_attempts
         SET status = 'dropped', block_number = NULL, block_hash = NULL, updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [locked.tenantId, params.attempt.id],
      );

      const piRes = await tx.query<Record<string, unknown>>(
        `UPDATE payment_intents
         SET status = 'reorged', version = version + 1, updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [locked.tenantId, locked.id],
      );

      await this.appendOutbox(tx, locked.tenantId, locked.id, 'payment_intent.reorged', {
        paymentIntentId: locked.id,
        txHash: params.attempt.txHash,
        previousBlockHash: params.attempt.blockHash,
      });

      return {
        intent: mapPaymentIntentRow(piRes.rows[0] as never),
        attempt: mapBroadcastAttemptRow(baRes.rows[0] as never),
      };
    });

    return {
      outcome: 'reorg_detected_compensated',
      intent: res.intent,
      winningAttempt: res.attempt,
    };
  }

  private async reverseExistingProvisionalIfNeeded(
    tx: DatabaseTransaction,
    intent: PaymentIntent,
  ): Promise<void> {
    const unreversedRes = await tx.query<{ id: string }>(
      `SELECT je.id
       FROM journal_entries je
       WHERE je.tenant_id = $1
         AND je.posting_tier = 'provisional'
         AND je.reference_type = 'payment_intent'
         AND je.reference_id = $2
         AND je.reverses_entry_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM journal_entries rev
           WHERE rev.reverses_entry_id = je.id
         )
       ORDER BY je.created_at ASC`,
      [intent.tenantId, intent.id],
    );

    for (const row of unreversedRes.rows) {
      await this.ledgerService.reverseJournalEntry(
        {
          tenantId: intent.tenantId,
          entryId: row.id,
          idempotencyKey: `provisional-reversal-of:${row.id}`,
          referenceType: 'payment_intent',
          referenceId: intent.id,
          description: `Compensating reversal of provisional entry ${row.id} for ${intent.id}`,
        },
        tx,
      );
    }
  }

  private assertMatchingTransferLog(
    intent: PaymentIntent,
    walletAddress: string,
    receipt: OnChainReceipt,
  ): void {
    const expectedFrom = normalizeEvmAddress(walletAddress);
    const expectedTo = normalizeEvmAddress(intent.recipient);

    for (const log of receipt.logs) {
      if (log.address !== intent.tokenAddress || log.topics.length < 3) {
        continue;
      }
      const [firstTopic, ...restTopics] = log.topics;
      if (!firstTopic) {
        continue;
      }
      try {
        const decoded = decodeEventLog({
          abi: ERC20_TRANSFER_EVENT_ABI,
          topics: [firstTopic, ...restTopics],
          data: log.data,
        });
        if (
          decoded.eventName === 'Transfer' &&
          normalizeEvmAddress(decoded.args.from) === expectedFrom &&
          normalizeEvmAddress(decoded.args.to) === expectedTo &&
          decoded.args.value === intent.amount
        ) {
          return;
        }
      } catch {
        // Ignore non-matching logs
      }
    }

    throw new ReconciliationRequiredError(
      `Receipt ${receipt.transactionHash} did not emit expected ERC-20 Transfer(from=${expectedFrom}, to=${expectedTo}, value=${intent.amount.toString()}) on token ${intent.tokenAddress}`,
      {
        paymentIntentId: intent.id,
        txHash: receipt.transactionHash,
        tokenAddress: intent.tokenAddress,
      },
    );
  }

  private async loadAttemptsDescending(
    tenantId: string,
    paymentIntentId: string,
  ): Promise<BroadcastAttempt[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM broadcast_attempts
       WHERE tenant_id = $1 AND payment_intent_id = $2
       ORDER BY attempt_number DESC`,
      [tenantId, paymentIntentId],
    );
    return res.rows.map((r) => mapBroadcastAttemptRow(r as never));
  }

  private async loadSigningRequest(tenantId: string, signingRequestId: string): Promise<SigningRequest> {
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM signing_requests WHERE tenant_id = $1 AND id = $2`,
      [tenantId, signingRequestId],
    );
    if (!res.rows[0]) {
      throw new ReconciliationRequiredError(`Missing SigningRequest ${signingRequestId}`);
    }
    return mapSigningRequestRow(res.rows[0] as never);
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
