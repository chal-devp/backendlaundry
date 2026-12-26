import type { PaymentStatus } from '@prisma/client';
import { AppError } from '../lib/errors.js';

export const ACTIVE_PAYMENT_STATUSES: PaymentStatus[] = ['PENDING', 'PROCESSING', 'REQUIRES_ACTION'];
export const SETTLEABLE_PAYMENT_STATUSES: PaymentStatus[] = ['PENDING', 'PROCESSING', 'REQUIRES_ACTION'];

export const ALLOWED_PAYMENT_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  PENDING: ['PROCESSING', 'PAID', 'FAILED', 'CANCELLED'],
  PROCESSING: ['REQUIRES_ACTION', 'PAID', 'FAILED', 'CANCELLED'],
  REQUIRES_ACTION: ['PAID', 'FAILED', 'CANCELLED'],
  PAID: ['REFUND_PROCESSING'],
  REFUND_PROCESSING: ['REFUNDED', 'PAID'],
  FAILED: [], CANCELLED: [], REFUNDED: []
};

export function isPaymentTransitionAllowed(from: PaymentStatus, to: PaymentStatus): boolean {
  return from === to || ALLOWED_PAYMENT_TRANSITIONS[from].includes(to);
}

export function assertPaymentTransition(from: PaymentStatus, to: PaymentStatus) {
  if (!isPaymentTransitionAllowed(from, to)) {
    throw new AppError(409, 'INVALID_PAYMENT_TRANSITION', `Payment cannot transition from ${from} to ${to}`);
  }
}
