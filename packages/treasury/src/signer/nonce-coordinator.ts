import { randomUUID } from 'node:crypto';
import {
  NonceConflictError,
  normalizeEvmAddress,
  parseChainId,
  type ChainId,
  type EvmAddress,
} from '@stp/contracts';
import { rowBigInt, rowInt, rowIsoTimestamp, type DatabaseTransaction, type QueryExecutor } from '../db/types.js';

export type NonceLeaseStatus = 'active' | 'confirmed' | 'released';

export interface NonceLease {
  readonly id: string;
  readonly tenantId: string;
  readonly signerAddress: EvmAddress;
  readonly chainId: ChainId;
  readonly nonce: bigint;
  readonly paymentIntentId: string;
  readonly status: NonceLeaseStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface NonceLeaseRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  signer_address: string;
  chain_id: unknown;
  nonce: unknown;
  payment_intent_id: string;
  status: NonceLeaseStatus;
  created_at: unknown;
  updated_at: unknown;
}

function mapNonceLease(row: NonceLeaseRow): NonceLease {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    signerAddress: normalizeEvmAddress(row.signer_address),
    chainId: parseChainId(rowInt(row.chain_id, 'chain_id')),
    nonce: rowBigInt(row.nonce, 'nonce'),
    paymentIntentId: row.payment_intent_id,
    status: row.status,
    createdAt: rowIsoTimestamp(row.created_at, 'created_at'),
    updatedAt: rowIsoTimestamp(row.updated_at, 'updated_at'),
  };
}

/**
 * Coordinates EVM transaction nonces per (signerAddress, chainId) inside PostgreSQL.
 * Guarantees:
 * - Concurrent intents using the same signer/chain serialize on signer_nonces row lock.
 * - One PaymentIntent obtains at most one active nonce lease; replacement txs reuse it.
 */
export class NonceCoordinator {
  public async acquireNonceForIntent(
    tx: DatabaseTransaction,
    params: {
      tenantId: string;
      paymentIntentId: string;
      signerAddress: EvmAddress;
      chainId: ChainId;
      onChainPendingNonce: bigint;
    },
  ): Promise<NonceLease> {
    const signerAddress = normalizeEvmAddress(params.signerAddress);
    const chainId = parseChainId(params.chainId);

    const existingActive = await tx.query<NonceLeaseRow>(
      `SELECT * FROM nonce_leases
       WHERE tenant_id = $1 AND payment_intent_id = $2 AND status = 'active'
       FOR UPDATE`,
      [params.tenantId, params.paymentIntentId],
    );
    if (existingActive.rows[0]) {
      return mapNonceLease(existingActive.rows[0]);
    }

    await tx.query(
      `INSERT INTO signer_nonces (signer_address, chain_id, next_nonce)
       VALUES ($1, $2, $3)
       ON CONFLICT (signer_address, chain_id) DO NOTHING`,
      [signerAddress, chainId, params.onChainPendingNonce.toString()],
    );

    const counterRes = await tx.query<{ next_nonce: unknown }>(
      `SELECT next_nonce FROM signer_nonces
       WHERE signer_address = $1 AND chain_id = $2
       FOR UPDATE`,
      [signerAddress, chainId],
    );
    const counterRow = counterRes.rows[0];
    if (!counterRow) {
      throw new NonceConflictError(`Missing signer_nonces row for (${signerAddress}, ${chainId})`);
    }

    const dbNextNonce = rowBigInt(counterRow.next_nonce, 'next_nonce');
    const allocatedNonce =
      params.onChainPendingNonce > dbNextNonce ? params.onChainPendingNonce : dbNextNonce;

    await tx.query(
      `UPDATE signer_nonces
       SET next_nonce = $1, updated_at = NOW()
       WHERE signer_address = $2 AND chain_id = $3`,
      [(allocatedNonce + 1n).toString(), signerAddress, chainId],
    );

    const leaseId = `nlease_${randomUUID()}`;
    const inserted = await tx.query<NonceLeaseRow>(
      `INSERT INTO nonce_leases (
        id, tenant_id, signer_address, chain_id, nonce, payment_intent_id, status
      ) VALUES ($1, $2, $3, $4, $5, $6, 'active')
      RETURNING *`,
      [
        leaseId,
        params.tenantId,
        signerAddress,
        chainId,
        allocatedNonce.toString(),
        params.paymentIntentId,
      ],
    );

    if (!inserted.rows[0]) {
      throw new NonceConflictError('Failed to allocate nonce lease');
    }
    return mapNonceLease(inserted.rows[0]);
  }

  public async getActiveLease(
    exec: QueryExecutor,
    tenantId: string,
    paymentIntentId: string,
  ): Promise<NonceLease | null> {
    const res = await exec.query<NonceLeaseRow>(
      `SELECT * FROM nonce_leases
       WHERE tenant_id = $1 AND payment_intent_id = $2 AND status = 'active'`,
      [tenantId, paymentIntentId],
    );
    return res.rows[0] ? mapNonceLease(res.rows[0]) : null;
  }

  public async confirmNonceLease(
    tx: DatabaseTransaction,
    tenantId: string,
    paymentIntentId: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE nonce_leases
       SET status = 'confirmed', updated_at = NOW()
       WHERE tenant_id = $1 AND payment_intent_id = $2 AND status = 'active'`,
      [tenantId, paymentIntentId],
    );
  }

  public async listLeasesForIntent(
    exec: QueryExecutor,
    tenantId: string,
    paymentIntentId: string,
  ): Promise<NonceLease[]> {
    const res = await exec.query<NonceLeaseRow>(
      `SELECT * FROM nonce_leases
       WHERE tenant_id = $1 AND payment_intent_id = $2
       ORDER BY created_at ASC`,
      [tenantId, paymentIntentId],
    );
    return res.rows.map(mapNonceLease);
  }
}
