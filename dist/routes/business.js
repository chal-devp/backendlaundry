import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { AppError, ah } from '../lib/errors.js';
import { authenticate, requireRole, requireApprovedOperator } from '../middleware/auth.js';
import { paramString, validateBody } from '../middleware/validate.js';
import { orderInclude } from './orders.js';
import { changeOrderStatusInTx, emitStatusNotification } from '../services/orderFlow.js';
import { notifyUser } from '../services/notifications.js';
import { normalizePhone } from './auth.js';
import { publicUser } from '../lib/serializers.js';
export const businessRouter = Router();
businessRouter.use(authenticate, requireRole('BUSINESS_OWNER', 'STAFF'), (req, res, next) => {
    // Pending owners/staff may view/update onboarding draft profile and draft service catalog only.
    const isDraftPreparation = req.path === '/profile' || (req.path === '/services' || req.path.startsWith('/services/'));
    if (isDraftPreparation)
        return next();
    return requireApprovedOperator(req, res, next);
});
export async function getBusinessContext(userId, role) {
    const owned = await prisma.laundryBusiness.findFirst({ where: { ownerId: userId }, orderBy: { createdAt: 'asc' } });
    if (owned)
        return { business: owned, isOwner: true, canManageOrders: true, canManageServices: true, membershipId: null };
    const membership = await prisma.businessStaff.findFirst({ where: { userId, isActive: true }, include: { business: true } });
    if (!membership)
        throw new AppError(404, 'BUSINESS_NOT_LINKED', 'Your account is not linked to an active laundry business');
    return { business: membership.business, isOwner: false, canManageOrders: membership.canManageOrders, canManageServices: membership.canManageServices, membershipId: membership.id };
}
const profileSchema = z.object({
    name: z.string().trim().min(3).max(100).optional(), description: z.string().max(500).optional(), phone: z.string().min(8).max(20).optional(),
    addressLine: z.string().min(3).max(200).optional(), city: z.string().min(2).max(80).optional(), latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(), deliveryFee: z.number().min(0).max(10000).optional(), minimumOrder: z.number().min(0).max(10000).optional(),
    deliveryPayout: z.number().min(0).max(10000).optional(), openingTime: z.string().regex(/^\d{2}:\d{2}$/).optional(), closingTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    isOpen: z.boolean().optional(), logoUrl: z.string().url().nullable().optional()
});
businessRouter.get('/profile', ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    const business = await prisma.laundryBusiness.findUniqueOrThrow({ where: { id: ctx.business.id }, include: { _count: { select: { services: true, orders: true } } } });
    res.json({ business, permissions: { isOwner: ctx.isOwner, canManageOrders: ctx.canManageOrders, canManageServices: ctx.canManageServices } });
}));
businessRouter.patch('/profile', validateBody(profileSchema), ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.isOwner && !ctx.canManageServices)
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to edit the business profile');
    const business = await prisma.laundryBusiness.update({ where: { id: ctx.business.id }, data: req.body });
    res.json(business);
}));
businessRouter.get('/dashboard', ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    const businessId = ctx.business.id;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const [byStatus, revenue, deliveredCount, todayOrders, recent, payments7d] = await Promise.all([
        prisma.order.groupBy({ by: ['status'], where: { businessId }, _count: { status: true } }),
        prisma.payment.aggregate({ where: { status: 'PAID', order: { businessId } }, _sum: { amount: true } }),
        prisma.order.count({ where: { businessId, status: 'DELIVERED' } }),
        prisma.order.count({ where: { businessId, createdAt: { gte: today } } }),
        prisma.order.findMany({ where: { businessId }, include: orderInclude, orderBy: { createdAt: 'desc' }, take: 8 }),
        prisma.payment.findMany({ where: { status: 'PAID', paidAt: { gte: new Date(Date.now() - 7 * 86400_000) }, order: { businessId } }, select: { paidAt: true, amount: true } })
    ]);
    const statuses = {};
    for (const g of byStatus)
        statuses[g.status] = g._count.status;
    const dailyMap = new Map();
    for (const p of payments7d) {
        const d = p.paidAt.toISOString().slice(0, 10);
        dailyMap.set(d, (dailyMap.get(d) || 0) + Number(p.amount));
    }
    res.json({
        revenue: Number(revenue._sum.amount ?? 0), deliveredCount, todayOrders, totalOrders: Object.values(statuses).reduce((a, b) => a + b, 0),
        statusCounts: statuses, ratingAverage: ctx.business.ratingAverage, ratingCount: ctx.business.ratingCount,
        dailyRevenue: [...dailyMap.entries()].map(([date, amount]) => ({ date, amount: Number(amount.toFixed(2)) })), recentOrders: recent
    });
}));
businessRouter.get('/orders', ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    const status = req.query.status;
    const validStatuses = ['ALL', 'PENDING', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKED_UP', 'RECEIVED_AT_LAUNDRY', 'WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'REJECTED'];
    if (status && !validStatuses.includes(status))
        throw new AppError(422, 'INVALID_STATUS_FILTER', 'Unknown order status filter');
    const items = await prisma.order.findMany({ where: { businessId: ctx.business.id, ...(status && status !== 'ALL' ? { status: status } : {}) }, include: orderInclude, orderBy: { createdAt: 'desc' }, take: 200 });
    res.json({ items, total: items.length });
}));
businessRouter.post('/orders/:id/status', validateBody(z.object({ status: z.enum(['CONFIRMED', 'REJECTED', 'RECEIVED_AT_LAUNDRY', 'WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY']), note: z.string().max(300).optional() })), ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.canManageOrders)
        throw new AppError(403, 'FORBIDDEN', 'You do not have order management permission');
    const order = await prisma.order.findFirst({ where: { id: paramString(req.params.id), businessId: ctx.business.id } });
    if (!order)
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (req.body.status === 'REJECTED' && order.status !== 'PENDING')
        throw new AppError(409, 'CANNOT_REJECT', 'Only pending orders can be rejected');
    const updated = await prisma.$transaction(async (tx) => {
        const o = await changeOrderStatusInTx(tx, order.id, req.body.status, req.auth.role, req.auth.userId, req.body.note || (req.body.status === 'REJECTED' ? 'Rejected by laundry' : undefined));
        if (req.body.status === 'REJECTED')
            await tx.payment.updateMany({ where: { orderId: o.id, status: { in: ['PENDING', 'PROCESSING', 'REQUIRES_ACTION'] } }, data: { status: 'CANCELLED' } });
        return tx.order.findUniqueOrThrow({ where: { id: o.id }, include: orderInclude });
    });
    res.json(updated);
    void emitStatusNotification(order.id, req.body.status);
}));
const SERVICE_CATEGORIES = ['REGULAR_WASH', 'WASH_AND_IRON', 'DRY_CLEANING', 'IRONING_ONLY', 'EXPRESS', 'BEDDING', 'SHOE_CLEANING'];
const serviceSchema = z.object({
    category: z.enum(SERVICE_CATEGORIES), name: z.string().trim().min(2).max(100), description: z.string().trim().min(3).max(400),
    price: z.number().positive().max(100000), unit: z.enum(['PER_KG', 'PER_ITEM']), processingHours: z.number().int().min(1).max(336), isActive: z.boolean().default(true)
});
businessRouter.get('/services', ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    res.json({ items: await prisma.service.findMany({ where: { businessId: ctx.business.id }, orderBy: [{ category: 'asc' }, { name: 'asc' }] }) });
}));
businessRouter.post('/services', validateBody(serviceSchema), ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.canManageServices)
        throw new AppError(403, 'FORBIDDEN', 'You do not have service management permission');
    res.status(201).json(await prisma.service.create({ data: { ...req.body, businessId: ctx.business.id } }));
}));
businessRouter.patch('/services/:serviceId', validateBody(serviceSchema.partial()), ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.canManageServices)
        throw new AppError(403, 'FORBIDDEN', 'You do not have service management permission');
    const found = await prisma.service.findFirst({ where: { id: paramString(req.params.serviceId), businessId: ctx.business.id } });
    if (!found)
        throw new AppError(404, 'SERVICE_NOT_FOUND', 'Service not found');
    res.json(await prisma.service.update({ where: { id: found.id }, data: req.body }));
}));
businessRouter.delete('/services/:serviceId', ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.canManageServices)
        throw new AppError(403, 'FORBIDDEN', 'You do not have service management permission');
    const found = await prisma.service.findFirst({ where: { id: paramString(req.params.serviceId), businessId: ctx.business.id } });
    if (!found)
        throw new AppError(404, 'SERVICE_NOT_FOUND', 'Service not found');
    res.json(await prisma.service.update({ where: { id: found.id }, data: { isActive: false } }));
}));
businessRouter.get('/agents', ah(async (_req, res) => {
    const users = await prisma.user.findMany({ where: { role: 'DELIVERY_AGENT', isActive: true, approvalStatus: 'APPROVED' }, select: { id: true, name: true, phone: true, email: true, location: true }, orderBy: { name: 'asc' } });
    res.json({ items: users });
}));
const taskIncludeForBusiness = { order: { include: orderInclude } };
businessRouter.post('/orders/:id/assign-agent', validateBody(z.object({ agentId: z.string().uuid(), type: z.enum(['PICKUP', 'DELIVERY']) })), ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.canManageOrders)
        throw new AppError(403, 'FORBIDDEN', 'You do not have order assignment permission');
    const agent = await prisma.user.findFirst({ where: { id: req.body.agentId, role: 'DELIVERY_AGENT', isActive: true, approvalStatus: 'APPROVED' } });
    if (!agent)
        throw new AppError(422, 'INVALID_AGENT', 'Selected delivery agent is unavailable or not approved');
    const task = await prisma.$transaction(async (tx) => {
        // Serialize assignments for the same order until commit. Related status writes share this transaction.
        await tx.$queryRaw `SELECT "id" FROM "Order" WHERE "id" = ${paramString(req.params.id)} FOR UPDATE`;
        const order = await tx.order.findUnique({ where: { id: paramString(req.params.id) } });
        if (!order || order.businessId !== ctx.business.id)
            throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
        const activeTasks = await tx.deliveryTask.findMany({ where: { orderId: order.id, type: req.body.type, status: { in: ['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS'] } } });
        const identical = activeTasks.find(t => t.agentId === agent.id);
        if (identical)
            return tx.deliveryTask.findUniqueOrThrow({ where: { id: identical.id }, include: taskIncludeForBusiness });
        if (req.body.type === 'PICKUP') {
            if (!['CONFIRMED', 'PICKUP_ASSIGNED'].includes(order.status))
                throw new AppError(409, 'PICKUP_NOT_ASSIGNABLE', 'Order must be confirmed before assigning pickup');
        }
        else if (order.status !== 'READY_FOR_DELIVERY') {
            throw new AppError(409, 'DELIVERY_NOT_ASSIGNABLE', 'Order must be ready for delivery before assigning a delivery agent');
        }
        if (activeTasks.length) {
            await tx.deliveryTask.updateMany({ where: { id: { in: activeTasks.map(t => t.id) }, status: { in: ['ASSIGNED', 'ACCEPTED'] } }, data: { status: 'CANCELLED' } });
            // Do not silently orphan an already accepted pickup task that changed after the lock.
            const stillActive = await tx.deliveryTask.count({ where: { id: { in: activeTasks.map(t => t.id) }, status: { in: ['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS'] } } });
            if (stillActive > 0)
                throw new AppError(409, 'ACTIVE_ASSIGNMENT_CONFLICT', 'An existing active assignment could not be replaced safely');
        }
        const created = await tx.deliveryTask.create({
            data: { orderId: order.id, agentId: agent.id, assignedById: req.auth.userId, type: req.body.type, earnings: ctx.business.deliveryPayout }
        });
        if (req.body.type === 'PICKUP' && order.status === 'CONFIRMED') {
            await changeOrderStatusInTx(tx, order.id, 'PICKUP_ASSIGNED', 'ADMIN', req.auth.userId, `Assigned to ${agent.name}`, true);
        }
        return tx.deliveryTask.findUniqueOrThrow({ where: { id: created.id }, include: taskIncludeForBusiness });
    });
    res.status(201).json(task);
    void notifyUser({ userId: agent.id, orderId: task.orderId, type: `${req.body.type}_TASK_ASSIGNED`, title: `${LaundryCatalogLabel(req.body.type)} task assigned`, body: `A ${req.body.type.toLowerCase()} task has been assigned to you. Open your tasks to accept.`, data: { taskId: task.id, orderId: task.orderId }, dedupeKey: `task-assigned-${task.id}` }).catch(() => undefined);
    if (req.body.type === 'PICKUP') {
        void notifyUser({ userId: task.order.customerId, orderId: task.orderId, type: 'DELIVERY_ASSIGNED', title: 'Pickup agent assigned', body: `${agent.name} has been assigned to pick up your order ${task.order.orderNumber}.`, dedupeKey: `pickup-agent-customer-${task.id}` }).catch(() => undefined);
    }
    if (req.body.type === 'DELIVERY') {
        void notifyUser({ userId: task.order.customerId, orderId: task.orderId, type: 'DELIVERY_ASSIGNED', title: 'Delivery assigned', body: `${agent.name} has been assigned to deliver your order.`, dedupeKey: `delivery-assigned-customer-${task.id}` }).catch(() => undefined);
    }
}));
function LaundryCatalogLabel(type) { return type === 'PICKUP' ? 'Pickup' : 'Delivery'; }
businessRouter.get('/staff', ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    const memberships = await prisma.businessStaff.findMany({ where: { businessId: ctx.business.id }, include: { user: true }, orderBy: { joinedAt: 'desc' } });
    res.json({ items: memberships.map(m => ({ id: m.id, title: m.title, canManageOrders: m.canManageOrders, canManageServices: m.canManageServices, isActive: m.isActive, joinedAt: m.joinedAt, user: publicUser(m.user) })), isOwner: ctx.isOwner });
}));
businessRouter.post('/staff', validateBody(z.object({
    name: z.string().trim().min(2).max(80), email: z.string().email().transform(v => v.toLowerCase()), phone: z.string().min(8).max(20).transform(normalizePhone), password: z.string().min(8).optional(),
    title: z.string().max(60).default('Laundry staff'), canManageOrders: z.boolean().default(true), canManageServices: z.boolean().default(true)
})), ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.isOwner)
        throw new AppError(403, 'FORBIDDEN', 'Only the business owner can add staff');
    const result = await prisma.$transaction(async (tx) => {
        let user = await tx.user.findUnique({ where: { email: req.body.email } });
        if (user && user.role !== 'STAFF')
            throw new AppError(409, 'USER_ROLE_CONFLICT', 'That email belongs to a non-staff account');
        if (!user) {
            if (!req.body.password)
                throw new AppError(422, 'PASSWORD_REQUIRED', 'A temporary password is required for a new staff account');
            user = await tx.user.create({ data: { name: req.body.name, email: req.body.email, phone: req.body.phone.replace(/\s/g, ''), passwordHash: await bcrypt.hash(req.body.password, 12), role: 'STAFF', approvalStatus: 'APPROVED' } });
        }
        const membership = await tx.businessStaff.create({ data: { businessId: ctx.business.id, userId: user.id, title: req.body.title, canManageOrders: req.body.canManageOrders, canManageServices: req.body.canManageServices } });
        return { ...membership, user: publicUser(user) };
    });
    res.status(201).json(result);
}));
businessRouter.patch('/staff/:membershipId', validateBody(z.object({ title: z.string().max(60).optional(), canManageOrders: z.boolean().optional(), canManageServices: z.boolean().optional(), isActive: z.boolean().optional() })), ah(async (req, res) => {
    const ctx = await getBusinessContext(req.auth.userId, req.auth.role);
    if (!ctx.isOwner)
        throw new AppError(403, 'FORBIDDEN', 'Only the business owner can manage staff');
    const m = await prisma.businessStaff.findFirst({ where: { id: paramString(req.params.membershipId), businessId: ctx.business.id } });
    if (!m)
        throw new AppError(404, 'STAFF_NOT_FOUND', 'Staff membership not found');
    const updated = await prisma.businessStaff.update({ where: { id: m.id }, data: req.body, include: { user: true } });
    res.json({ id: updated.id, title: updated.title, canManageOrders: updated.canManageOrders, canManageServices: updated.canManageServices, isActive: updated.isActive, user: publicUser(updated.user) });
}));
