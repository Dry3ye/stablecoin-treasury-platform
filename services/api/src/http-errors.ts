import { ZodError } from 'zod';
import {
  ApprovalPolicyError,
  AssetMismatchError,
  AssetPrecisionError,
  BroadcastTimeoutError,
  ConcurrencyConflictError,
  ExternalRpcError,
  ForbiddenError,
  IdempotencyConflictError,
  InvalidStateTransitionError,
  LedgerAccountNotFoundError,
  NonceConflictError,
  PaymentIntentNotFoundError,
  ReconciliationRequiredError,
  TreasuryDomainError,
  UnauthorizedError,
  UnsupportedAssetError,
  ValidationError,
  WalletNotFoundError,
} from '@stp/contracts';

export interface HttpErrorResponse {
  readonly statusCode: number;
  readonly body: {
    readonly error: {
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly correlationId: string;
      readonly details?: Record<string, unknown>;
    };
  };
}

export function mapErrorToHttp(err: unknown, correlationId: string): HttpErrorResponse {
  if (err instanceof ZodError) {
    return {
      statusCode: 400,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          retryable: false,
          correlationId,
          details: { issues: err.issues },
        },
      },
    };
  }

  if (err instanceof TreasuryDomainError) {
    let statusCode = 400;

    if (err instanceof UnauthorizedError) {
      statusCode = 401;
    } else if (err instanceof ForbiddenError) {
      statusCode = 403;
    } else if (err instanceof ApprovalPolicyError) {
      statusCode = err.message.includes('Independent approver required') ? 403 : 422;
    } else if (
      err instanceof PaymentIntentNotFoundError ||
      err instanceof WalletNotFoundError ||
      err instanceof LedgerAccountNotFoundError
    ) {
      statusCode = 404;
    } else if (
      err instanceof IdempotencyConflictError ||
      err instanceof ConcurrencyConflictError ||
      err instanceof InvalidStateTransitionError ||
      err instanceof ReconciliationRequiredError ||
      err instanceof NonceConflictError
    ) {
      statusCode = 409;
    } else if (
      err instanceof ValidationError ||
      err instanceof AssetPrecisionError ||
      err instanceof AssetMismatchError ||
      err instanceof UnsupportedAssetError
    ) {
      statusCode = 400;
    } else if (err instanceof BroadcastTimeoutError) {
      statusCode = 504;
    } else if (err instanceof ExternalRpcError) {
      statusCode = 502;
    }

    return {
      statusCode,
      body: {
        error: {
          code: err.code,
          message: err.message,
          retryable: err.retryable,
          correlationId,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      },
    };
  }

  return {
    statusCode: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Unexpected internal error',
        retryable: false,
        correlationId,
      },
    },
  };
}
