import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { AppError, ah } from '../lib/errors.js';
import { calculateLines, calculateTotals } from '../domain/pricing.js';
import { ORDER_FLOW } from '../domain/orderState.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { pageParams, paramString, validateBody } from '../middleware/validate.js';
import { changeOrderStatusInTx } from '../services/orderFlow.js';
import { notifyNewOrderBusiness } from '../services/notifications.js';
export const ordersRouter = Router();
export const orderInclude = {
    customer: { select: { id: true, name: true, phone: true } },
    business: { select: { id: true, name: true, logoUrl: true, phone: true, addressLine: true, city: true, latitude: true, longitude: true, ratingAverage: true } },
    items: true,
    statusHistory: { orderBy: { createdAt: 'asc' } },
    tasks: {
        orderBy: { createdAt: 'desc' },
        include: { agent: { select: { id: true, name: true, phone: true, location: true } } }
    },
    payments: { orderBy: { createdAt: 'desc' }, include: { transactions: { orderBy: { createdAt: 'desc' }, take: 5 } } },
    review: true
};
export async function canAccessOrder(userId, role, order) {
    if (role === 'ADMIN' || order.customerId === userId)
        return true;
    if (role === 'BUSINESS_OWNER') {
        const own = await prisma.laundryBusiness.findFirst({ where: { id: order.businessId, ownerId: userId }, select: { id: true } });
        return Boolean(own);
    }
    if (role === 'STAFF') {
        const staff = await prisma.businessStaff.findFirst({ where: { businessId: order.businessId, userId, isActive: true }, select: { id: true } });
        return Boolean(staff);
    }
    if (role === 'DELIVERY_AGENT') {
        const task = await prisma.deliveryTask.findFirst({ where: { orderId: order.id, agentId: userId }, select: { id: true } });
        return Boolean(task);
    }
    return false;
}
const locationSchema = z.object({
    label: z.string().max(40).optional(), line1: z.string().min(3).max(200), city: z.string().min(2).max(80).default('Addis Ababa'),
    contactName: z.string().min(2).max(80), contactPhone: z.string().min(8).max(20), instructions: z.string().max(300).optional(),
    latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180)
});
export const createOrderSchema = z.object({
    businessId: z.string().uuid(),
    items: z.array(z.object({ serviceId: z.string().uuid(), clothingCategory: z.string().min(2).max(40), quantity: z.number().int().min(1).max(200), weightKg: z.number().min(0).max(500) })).min(1).max(40),
    pickupAddressId: z.string().uuid().optional(), deliveryAddressId: z.string().uuid().optional(),
    pickupLocation: locationSchema.optional(), deliveryLocation: locationSchema.optional(),
    pickupAt: z.string().datetime({ offset: true }), pickupWindowMinutes: z.number().int().min(30).max(360).default(120),
    deliveryPreference: z.enum(['STANDARD', 'EXPRESS', 'SCHEDULED']).default('STANDARD'),
    preferredDeliveryAt: z.string().datetime({ offset: true }).optional(),
    specialInstructions: z.string().max(600).optional(), paymentMethod: z.enum(['CASH_ON_DELIVERY', 'TELEBIRR', 'CBE_BIRR']),
    promoCode: z.string().trim().max(30).optional(), idempotencyKey: z.string().min(8).max(80).optional()
}).refine(v => v.pickupAddressId || v.pickupLocation, 'Pickup address or location is required')
    .refine(v => v.deliveryAddressId || v.deliveryLocation, 'Delivery address or location is required');
ordersRouter.post('/', authenticate, requireRole('CUSTOMER'), validateBody(createOrderSchema), ah(async (req, res) => {
    const idempotencyKey = req.headers['idempotency-key']?.slice(0, 80) || req.body.idempotencyKey || null;
    if (idempotencyKey) {
        const existing = await prisma.order.findUnique({ where: { customerId_idempotencyKey: { customerId: req.auth.userId, idempotencyKey } }, include: orderInclude });
        if (existing)
            return res.status(200).json(existing);
    }
    const [business, services, pickupAddress, deliveryAddress] = await Promise.all([
        prisma.laundryBusiness.findUnique({ where: { id: req.body.businessId } }),
        prisma.service.findMany({ where: { businessId: req.body.businessId } }),
        req.body.pickupAddressId ? prisma.address.findFirst({ where: { id: req.body.pickupAddressId, userId: req.auth.userId } }) : null,
        req.body.deliveryAddressId ? prisma.address.findFirst({ where: { id: req.body.deliveryAddressId, userId: req.auth.userId } }) : null
    ]);
    if (!business || business.status !== 'ACTIVE')
        throw new AppError(422, 'LAUNDRY_UNAVAILABLE', 'Selected laundry is not currently accepting orders');
    if (req.body.pickupAddressId && !pickupAddress)
        throw new AppError(422, 'INVALID_PICKUP_ADDRESS', 'Pickup address was not found');
    if (req.body.deliveryAddressId && !deliveryAddress)
        throw new AppError(422, 'INVALID_DELIVERY_ADDRESS', 'Delivery address was not found');
    const pickupSnap = pickupAddress ?? req.body.pickupLocation;
    const deliverySnap = deliveryAddress ?? req.body.deliveryLocation;
    const pickupAt = new Date(req.body.pickupAt);
    if (pickupAt.getTime() < Date.now() - 5 * 60_000 || pickupAt.getTime() > Date.now() + 60 * 86400_000)
        throw new AppError(422, 'INVALID_PICKUP_DATE', 'Pickup time must be from now up to 60 days in the future');
    const lines = calculateLines(req.body.items, services);
    let promo = null;
    if (req.body.promoCode) {
        promo = await prisma.promotion.findFirst({ where: { code: req.body.promoCode.toUpperCase(), isActive: true, OR: [{ businessId: null }, { businessId: business.id }] } });
        if (!promo || promo.startsAt > new Date() || promo.endsAt < new Date())
            throw new AppError(422, 'INVALID_PROMO', 'Promo code is invalid or expired');
    }
    const totals = calculateTotals(lines, business.deliveryFee, business.minimumOrder, promo?.discountPercent ?? 0, promo ? Number(promo.maxDiscount) : 0, req.body.deliveryPreference);
    const maxHours = Math.max(...services.filter(s => lines.some(l => l.serviceId === s.id)).map(s => s.processingHours), 24);
    const orderNumber = `LG-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    try {
        const order = await prisma.$transaction(async (tx) => {
            const created = await tx.order.create({
                data: {
                    orderNumber, customerId: req.auth.userId, businessId: business.id, pickupAddressId: pickupAddress?.id,
                    deliveryAddressId: deliveryAddress?.id, pickupAddressSnapshot: pickupSnap,
                    deliveryAddressSnapshot: deliverySnap,
                    pickupLatitude: pickupSnap.latitude, pickupLongitude: pickupSnap.longitude,
                    deliveryLatitude: deliverySnap.latitude, deliveryLongitude: deliverySnap.longitude,
                    pickupAt, pickupWindowMinutes: req.body.pickupWindowMinutes, deliveryPreference: req.body.deliveryPreference,
                    preferredDeliveryAt: req.body.preferredDeliveryAt ? new Date(req.body.preferredDeliveryAt) : null,
                    specialInstructions: req.body.specialInstructions, subtotal: totals.subtotal, deliveryFee: totals.deliveryFee,
                    discount: totals.discount, total: totals.total, paymentMethod: req.body.paymentMethod,
                    idempotencyKey, estimatedReadyAt: new Date(pickupAt.getTime() + maxHours * 3600_000),
                    items: { create: lines.map(l => ({ ...l, serviceId: l.serviceId })) },
                    statusHistory: { create: { toStatus: 'PENDING', changedById: req.auth.userId, note: 'Booking placed' } },
                    ...(req.body.paymentMethod === 'CASH_ON_DELIVERY' ? { payments: { create: { customerId: req.auth.userId, method: 'CASH_ON_DELIVERY', amount: totals.total, status: 'PENDING' } } } : {})
                },
                include: orderInclude
            });
            return created;
        });
        res.status(201).json(order);
        void notifyNewOrderBusiness(order.id, business.id);
    }
    catch (e) {
        if (e.code === 'P2002' && idempotencyKey) {
            const existing = await prisma.order.findUniqueOrThrow({ where: { customerId_idempotencyKey: { customerId: req.auth.userId, idempotencyKey } }, include: orderInclude });
            return res.status(200).json(existing);
        }
        throw e;
    }
}));
ordersRouter.get('/', authenticate, ah(async (req, res) => {
    const { page, limit, skip } = pageParams(req.query);
    const status = req.query.status;
    const validStatuses = ['PENDING', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKED_UP', 'RECEIVED_AT_LAUNDRY', 'WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'REJECTED'];
    if (status && !validStatuses.includes(status))
        throw new AppError(422, 'INVALID_STATUS_FILTER', 'Unknown order status filter');
    const roleScope = req.auth.role === 'CUSTOMER' ? { customerId: req.auth.userId } :
        req.auth.role === 'DELIVERY_AGENT' ? { tasks: { some: { agentId: req.auth.userId } } } :
            req.auth.role === 'BUSINESS_OWNER' ? { business: { ownerId: req.auth.userId } } :
                req.auth.role === 'STAFF' ? { business: { staff: { some: { userId: req.auth.userId, isActive: true } } } } : {};
    const where = {
        AND: [roleScope, ...(status ? [{ status: status }] : [])]
    };
    const [items, total] = await Promise.all([
        prisma.order.findMany({ where, include: orderInclude, orderBy: { createdAt: 'desc' }, skip, take: limit }),
        prisma.order.count({ where })
    ]);
    res.json({ items, total, page, limit });
}));
ordersRouter.get('/:id', authenticate, ah(async (req, res) => {
    const order = await prisma.order.findUnique({ where: { id: paramString(req.params.id) }, include: orderInclude });
    if (!order || !(await canAccessOrder(req.auth.userId, req.auth.role, order)))
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    res.json(order);
}));
ordersRouter.post('/:id/cancel', authenticate, requireRole('CUSTOMER'), validateBody(z.object({ reason: z.string().trim().min(3).max(300).default('Cancelled by customer') })), ah(async (req, res) => {
    const order = await prisma.order.findFirst({ where: { id: paramString(req.params.id), customerId: req.auth.userId } });
    if (!order)
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (!['PENDING', 'CONFIRMED'].includes(order.status))
        throw new AppError(409, 'CANNOT_CANCEL', 'This order can no longer be cancelled');
    const updated = await prisma.$transaction(async (tx) => {
        const o = await changeOrderStatusInTx(tx, order.id, 'CANCELLED', 'CUSTOMER', req.auth.userId, req.body.reason);
        await tx.payment.updateMany({ where: { orderId: order.id, status: { in: ['PENDING', 'PROCESSING', 'REQUIRES_ACTION'] } }, data: { status: 'CANCELLED' } });
        return tx.order.findUniqueOrThrow({ where: { id: o.id }, include: orderInclude });
    });
    res.json(updated);
}));
export function canonicalFlow(status) { return ORDER_FLOW.includes(status) ? status : null; }
