import type { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { STATUS_LABELS } from '../domain/orderState.js';
import { sanitizePayload } from '../lib/serializers.js';

let firebaseReady: boolean | null = null;
async function getFirebase() {
  if (firebaseReady === false) return null;
  if (!envHasFirebase()) { firebaseReady = false; return null; }
  const admin = await import('firebase-admin');
  if (!admin.default.apps.length) {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      admin.default.initializeApp({ credential: admin.default.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
    } else {
      admin.default.initializeApp({ credential: admin.default.credential.applicationDefault() });
    }
  }
  firebaseReady = true;
  return admin.default;
}
function envHasFirebase() { return Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS); }

export async function notifyUser(input: { userId: string; title: string; body: string; type: string; orderId?: string; data?: Record<string, unknown>; dedupeKey?: string }) {
  let notification;
  try {
    notification = await prisma.notification.create({
      data: {
        userId: input.userId, title: input.title, body: input.body, type: input.type, orderId: input.orderId,
        data: (sanitizePayload(input.data ?? { orderId: input.orderId ?? null })) as Prisma.InputJsonValue,
        dedupeKey: input.dedupeKey
      }
    });
  } catch (e: unknown) {
    if (input.dedupeKey && (e as { code?: string }).code === 'P2002') {
      return prisma.notification.findUniqueOrThrow({ where: { userId_dedupeKey: { userId: input.userId, dedupeKey: input.dedupeKey } } });
    }
    throw e;
  }
  const tokens = await prisma.deviceToken.findMany({ where: { userId: input.userId }, select: { token: true } });
  if (!tokens.length) return notification;
  const admin = await getFirebase();
  if (!admin) return notification;
  const result = await admin.messaging().sendEachForMulticast({
    tokens: tokens.map(t => t.token),
    notification: { title: input.title, body: input.body },
    data: Object.fromEntries(Object.entries({ orderId: input.orderId ?? '', type: input.type, ...(input.data ?? {}) }).map(([k, v]) => [k, String(v)])),
    android: { priority: 'high', notification: { channelId: 'laundrygo_orders' } }
  });
  const invalid: string[] = [];
  result.responses.forEach((r, i) => {
    const code = r.error?.code ?? '';
    if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token')) invalid.push(tokens[i].token);
  });
  if (invalid.length) await prisma.deviceToken.deleteMany({ where: { token: { in: invalid } } });
  return prisma.notification.update({ where: { id: notification.id }, data: { pushStatus: result.successCount > 0 ? 'SENT' : 'PARTIAL_FAILED' } });
}

const STATUS_COPY: Partial<Record<OrderStatus, { type: string; title: string; body: (num: string) => string }>> = {
  CONFIRMED: { type: 'ORDER_CONFIRMED', title: 'Order confirmed', body: n => `Your order ${n} has been confirmed by the laundry.` },
  PICKUP_ASSIGNED: { type: 'DELIVERY_ASSIGNED', title: 'Pickup agent assigned', body: n => `A pickup agent has been assigned for order ${n}.` },
  PICKED_UP: { type: 'PICKUP_CONFIRMED', title: 'Clothes picked up', body: n => `Pickup confirmed for order ${n}.` },
  RECEIVED_AT_LAUNDRY: { type: 'CLOTHES_RECEIVED', title: 'Clothes received', body: n => `The laundry has received your clothes for order ${n}.` },
  WASHING: { type: 'WASHING_STARTED', title: 'Washing started', body: n => `Washing has started for order ${n}.` },
  READY_FOR_DELIVERY: { type: 'LAUNDRY_COMPLETED', title: 'Laundry completed', body: n => `Your clothes are clean and ready for order ${n}.` },
  OUT_FOR_DELIVERY: { type: 'OUT_FOR_DELIVERY', title: 'Out for delivery', body: n => `Your order ${n} is on its way to you.` },
  DELIVERED: { type: 'DELIVERY_COMPLETED', title: 'Delivery completed', body: n => `Order ${n} has been delivered. Enjoy your fresh laundry!` }
};

export async function notifyOrderStatus(orderId: string, status: OrderStatus) {
  const copy = STATUS_COPY[status];
  if (!copy) return;
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true, customerId: true } });
  await notifyUser({ userId: order.customerId, orderId, type: copy.type, title: copy.title, body: copy.body(order.orderNumber), data: { status } });
}

export async function notifyNewOrderBusiness(orderId: string, businessId: string) {
  const [order, staff] = await Promise.all([
    prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true, total: true } }),
    prisma.businessStaff.findMany({ where: { businessId, isActive: true, canManageOrders: true }, select: { userId: true } })
  ]);
  const business = await prisma.laundryBusiness.findUniqueOrThrow({ where: { id: businessId }, select: { ownerId: true } });
  const ids = [...new Set([business.ownerId, ...staff.map(s => s.userId)])];
  await Promise.all(ids.map(userId => notifyUser({
    userId, type: 'NEW_ORDER', title: `New order ${order.orderNumber}`,
    body: `A new order (${Number(order.total).toFixed(2)} ETB) is awaiting confirmation.`, orderId, data: { status: 'PENDING' }
  })));
}
