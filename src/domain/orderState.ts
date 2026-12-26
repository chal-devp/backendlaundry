import type { OrderStatus, Role } from '@prisma/client';
import { AppError } from '../lib/errors.js';

export const ORDER_FLOW: OrderStatus[] = [
  'PENDING', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKED_UP', 'RECEIVED_AT_LAUNDRY',
  'WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED'
];

export const STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING: 'Pending', CONFIRMED: 'Confirmed', PICKUP_ASSIGNED: 'Pickup Assigned',
  PICKED_UP: 'Picked Up', RECEIVED_AT_LAUNDRY: 'Received at Laundry', WASHING: 'Washing',
  DRYING: 'Drying', IRONING: 'Ironing', READY_FOR_DELIVERY: 'Ready for Delivery',
  OUT_FOR_DELIVERY: 'Out for Delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled', REJECTED: 'Rejected'
};

const ALLOWED: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED', 'REJECTED'],
  CONFIRMED: ['PICKUP_ASSIGNED', 'CANCELLED'],
  PICKUP_ASSIGNED: ['PICKED_UP', 'CONFIRMED'],
  PICKED_UP: ['RECEIVED_AT_LAUNDRY'],
  RECEIVED_AT_LAUNDRY: ['WASHING'],
  WASHING: ['DRYING'],
  DRYING: ['IRONING'],
  IRONING: ['READY_FOR_DELIVERY'],
  READY_FOR_DELIVERY: ['OUT_FOR_DELIVERY'],
  OUT_FOR_DELIVERY: ['DELIVERED'],
  DELIVERED: [], CANCELLED: [], REJECTED: []
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED[from]?.includes(to) ?? false;
}

export function assertTransition(from: OrderStatus, to: OrderStatus, actorRole: Role, viaTask = false) {
  if (from === to) return;
  if (!canTransition(from, to)) {
    throw new AppError(409, 'INVALID_STATUS_TRANSITION', `Cannot move an order from ${STATUS_LABELS[from]} to ${STATUS_LABELS[to]}`);
  }
  if (actorRole === 'CUSTOMER') {
    if (to !== 'CANCELLED' || !['PENDING', 'CONFIRMED'].includes(from)) {
      throw new AppError(403, 'FORBIDDEN', 'Customers can only cancel orders before pickup is assigned');
    }
  } else if (actorRole === 'DELIVERY_AGENT') {
    const allowed = (from === 'PICKUP_ASSIGNED' && to === 'PICKED_UP') ||
      (from === 'READY_FOR_DELIVERY' && to === 'OUT_FOR_DELIVERY') ||
      (from === 'OUT_FOR_DELIVERY' && to === 'DELIVERED');
    if (!viaTask || !allowed) throw new AppError(403, 'FORBIDDEN', 'Agents must update status through an assigned delivery task');
  } else if (actorRole === 'STAFF' || actorRole === 'BUSINESS_OWNER') {
    const forbiddenDirect = ['PICKUP_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'];
    if (forbiddenDirect.includes(to)) {
      throw new AppError(403, 'FORBIDDEN', 'This transition must be completed by the assigned pickup/delivery agent or customer');
    }
  }
}

export function progressPercent(status: OrderStatus): number {
  if (status === 'DELIVERED') return 100;
  const idx = ORDER_FLOW.indexOf(status);
  return idx < 0 ? 0 : Math.round((idx / (ORDER_FLOW.length - 1)) * 100);
}
