export type DomainErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'ASSET_PRECISION_ERROR'
  | 'ASSET_MISMATCH_ERROR'
  | 'UNSUPPORTED_ASSET_ERROR'
  | 'WALLET_NOT_FOUND'
  | 'PAYMENT_INTENT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_STATE_TRANSITION'
  | 'APPROVAL_POLICY_ERROR'
  | 'CONCURRENCY_CONFLICT'
  | 'UNBALANCED_JOURNAL'
  | 'LEDGER_IMMUTABILITY_VIOLATION'
  | 'LEDGER_ACCOUNT_NOT_FOUND'
  | 'NONCE_CONFLICT'
  | 'BROADCAST_TIMEOUT'
  | 'EXTERNAL_RPC_ERROR'
  | 'SIGNER_BOUNDARY_ERROR'
  | 'RECONCILIATION_REQUIRED'
  | 'WORKER_LEASE_LOST';

export class TreasuryDomainError extends Error {
  public readonly code: DomainErrorCode;
  public readonly retryable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: DomainErrorCode,
    message: string,
    options?: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.retryable = options?.retryable ?? false;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export class ValidationError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, details !== undefined ? { details } : undefined);
  }
}

export class UnauthorizedError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('UNAUTHORIZED', message, details !== undefined ? { details } : undefined);
  }
}

export class ForbiddenError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('FORBIDDEN', message, details !== undefined ? { details } : undefined);
  }
}

export class AssetPrecisionError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('ASSET_PRECISION_ERROR', message, details !== undefined ? { details } : undefined);
  }
}

export class AssetMismatchError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('ASSET_MISMATCH_ERROR', message, details !== undefined ? { details } : undefined);
  }
}

export class UnsupportedAssetError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('UNSUPPORTED_ASSET_ERROR', message, details !== undefined ? { details } : undefined);
  }
}

export class WalletNotFoundError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('WALLET_NOT_FOUND', message, details !== undefined ? { details } : undefined);
  }
}

export class PaymentIntentNotFoundError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('PAYMENT_INTENT_NOT_FOUND', message, details !== undefined ? { details } : undefined);
  }
}

export class IdempotencyConflictError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('IDEMPOTENCY_CONFLICT', message, details !== undefined ? { details } : undefined);
  }
}

export class InvalidStateTransitionError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_STATE_TRANSITION', message, details !== undefined ? { details } : undefined);
  }
}

export class ApprovalPolicyError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('APPROVAL_POLICY_ERROR', message, details !== undefined ? { details } : undefined);
  }
}

export class ConcurrencyConflictError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('CONCURRENCY_CONFLICT', message, {
      retryable: true,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class UnbalancedJournalError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('UNBALANCED_JOURNAL', message, details !== undefined ? { details } : undefined);
  }
}

export class LedgerImmutabilityError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('LEDGER_IMMUTABILITY_VIOLATION', message, details !== undefined ? { details } : undefined);
  }
}

export class LedgerAccountNotFoundError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('LEDGER_ACCOUNT_NOT_FOUND', message, details !== undefined ? { details } : undefined);
  }
}

export class NonceConflictError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('NONCE_CONFLICT', message, details !== undefined ? { details } : undefined);
  }
}

export class BroadcastTimeoutError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super('BROADCAST_TIMEOUT', message, {
      retryable: false, // Uncertain external side effect must be reconciled, never blindly retried.
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class ExternalRpcError extends TreasuryDomainError {
  constructor(message: string, options?: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown }) {
    super('EXTERNAL_RPC_ERROR', message, options);
  }
}

export class SignerBoundaryError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super('SIGNER_BOUNDARY_ERROR', message, {
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class ReconciliationRequiredError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('RECONCILIATION_REQUIRED', message, details !== undefined ? { details } : undefined);
  }
}

export class WorkerLeaseLostError extends TreasuryDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('WORKER_LEASE_LOST', message, {
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    });
  }
}
