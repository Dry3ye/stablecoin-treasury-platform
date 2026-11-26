import { InvalidStateTransitionError } from './errors.js';

export const PAYMENT_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'signing',
  'signed',
  'submitted',
  'included',
  'finalized',
  'rejected',
  'expired',
  'failed',
  'unknown',
  'reorged',
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const TERMINAL_PAYMENT_STATUSES: ReadonlySet<PaymentStatus> = new Set([
  'finalized',
  'rejected',
  'expired',
  'failed',
]);

export const PAYMENT_STATE_TRANSITIONS: Readonly<Record<PaymentStatus, ReadonlyArray<PaymentStatus>>> = {
  draft: ['pending_approval', 'rejected', 'expired'],
  pending_approval: ['approved', 'rejected', 'expired', 'draft'],
  approved: ['signing', 'rejected', 'expired', 'draft'],
  signing: ['signed', 'failed', 'expired', 'unknown'],
  signed: ['submitted', 'failed', 'expired', 'unknown'],
  submitted: ['included', 'failed', 'unknown', 'submitted'],
  included: ['finalized', 'reorged', 'failed'],
  reorged: ['submitted', 'included', 'failed', 'unknown'],
  unknown: ['submitted', 'included', 'finalized', 'failed'],
  finalized: [],
  rejected: [],
  expired: [],
  failed: [],
};

export function canTransitionPaymentStatus(from: PaymentStatus, to: PaymentStatus): boolean {
  return PAYMENT_STATE_TRANSITIONS[from].includes(to);
}

export function assertValidPaymentTransition(from: PaymentStatus, to: PaymentStatus): void {
  if (!canTransitionPaymentStatus(from, to)) {
    throw new InvalidStateTransitionError(
      `Illegal payment status transition from '${from}' to '${to}'`,
      { from, to, allowed: PAYMENT_STATE_TRANSITIONS[from] },
    );
  }
}
