import type { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { assertTransition } from '../domain/orderState.js';
import { AppError } from '../lib/errors.js';
import { notifyOrderStatus } from './notifications.js';

export async function changeOrderStatusInTx(tx: Prisma.TransactionClient, orderId: string, to: OrderStatus, actorRole: Parameters<typeof assertTransition>[2], userId: string, note?: string, viaTask = false) {
  const current = await tx.order.findUnique({ where: { id: orderId } });
  if (!current) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (current.status === to) {
    throw new AppError(409, 'ORDER_STATUS_UNCHANGED', `Order is already in ${current.status}`);
  }
  assertTransition(current.status, to, actorRole, viaTask);
  const now = new Date();
  // Optimistic concurrency control at the database row: only one concurrent transition from `current.status` succeeds.
  const updatedCount = await tx.order.updateMany({
    where: { id: orderId, status: current.status },
    data: { status: to, updatedAt: now, ...(to === 'CANCELLED' || to === 'REJECTED' ? { cancellationReason: note } : {}), ...(to === 'DELIVERED' ? { completedAt: now } : {}) }
  });
  if (!updatedCount.count) {
    throw new AppError(409, 'CONCURRENT_ORDER_UPDATE', 'Order status changed concurrently; reload and retry');
  }
  await tx.orderStatusHistory.create({ data: { orderId, fromStatus: current.status, toStatus: to, changedById: userId, note, createdAt: now } });
  return tx.order.findUniqueOrThrow({ where: { id: orderId } });
}

export async function emitStatusNotification(orderId: string, status: OrderStatus) {
  try { await notifyOrderStatus(orderId, status); } catch { console.error(JSON.stringify({ event: 'notification_delivery_failed', orderId, status })); }
}
