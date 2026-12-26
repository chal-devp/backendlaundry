import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { AppError, ah } from '../lib/errors.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { revokeAllUserSessionsInTx } from '../services/authTokens.js';
import { pageParams, paramString, validateBody } from '../middleware/validate.js';
import { publicUser } from '../lib/serializers.js';
import { orderInclude } from './orders.js';
import { changeOrderStatusInTx, emitStatusNotification } from '../services/orderFlow.js';
import { requestProviderRefund } from '../services/payments.js';
export const adminRouter = Router();
adminRouter.use(authenticate, requireRole('ADMIN'));
adminRouter.get('/overview', ah(async (_req, res) => {
    const [usersByRole, businessesByStatus, ordersByStatus, paidRevenue, totalOrders, activeUsers] = await Promise.all([
        prisma.user.groupBy({ by: ['role'], _count: { role: true } }),
        prisma.laundryBusiness.groupBy({ by: ['status'], _count: { status: true } }),
        prisma.order.groupBy({ by: ['status'], _count: { status: true } }),
        prisma.payment.aggregate({ where: { status: 'PAID' }, _sum: { amount: true }, _count: { id: true } }),
        prisma.order.count(), prisma.user.count({ where: { isActive: true } })
    ]);
    const recentOrders = await prisma.order.findMany({ include: orderInclude, orderBy: { createdAt: 'desc' }, take: 12 });
    res.json({
        usersByRole: Object.fromEntries(usersByRole.map(x => [x.role, x._count.role])),
        businessesByStatus: Object.fromEntries(businessesByStatus.map(x => [x.status, x._count.status])),
        ordersByStatus: Object.fromEntries(ordersByStatus.map(x => [x.status, x._count.status])),
        revenue: Number(paidRevenue._sum.amount ?? 0), paidPayments: paidRevenue._count.id, totalOrders, activeUsers, recentOrders
    });
}));
adminRouter.get('/users', ah(async (req, res) => {
    const { q, role } = req.query;
    const { page, limit, skip } = pageParams(req.query);
    const where = { ...(role && role !== 'ALL' ? { role: role } : {}), ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { phone: { contains: q, mode: 'insensitive' } }] } : {}) };
    const [users, total] = await Promise.all([prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit }), prisma.user.count({ where })]);
    res.json({ items: users.map(publicUser), total, page, limit });
}));
adminRouter.patch('/users/:id', validateBody(z.object({
    isActive: z.boolean().optional(), role: z.enum(['CUSTOMER', 'DELIVERY_AGENT', 'BUSINESS_OWNER', 'STAFF', 'ADMIN']).optional(),
    approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional()
})), ah(async (req, res) => {
    const id = paramString(req.params.id);
    if (id === req.auth.userId && (req.body.isActive === false || (req.body.role && req.body.role !== 'ADMIN')))
        throw new AppError(409, 'CANNOT_DISABLE_SELF', 'You cannot disable or demote your own admin account');
    if (req.body.approvalStatus && req.body.approvalStatus !== 'PENDING') {
        await applyApprovalDecision(id, req.body.approvalStatus, undefined, req.auth.userId);
    }
    const user = await prisma.$transaction(async (tx) => {
        const current = await tx.user.findUniqueOrThrow({ where: { id } });
        const sensitiveChange = (req.body.isActive !== undefined && req.body.isActive !== current.isActive) || (req.body.role !== undefined && req.body.role !== current.role);
        if (sensitiveChange) {
            const updated = await tx.user.update({ where: { id }, data: req.body });
            await revokeAllUserSessionsInTx(tx, id);
            return updated;
        }
        return tx.user.update({ where: { id }, data: { ...(req.body.isActive !== undefined ? { isActive: req.body.isActive } : {}) } });
    });
    res.json(publicUser(user));
}));
async function applyApprovalDecision(subjectUserId, decision, reason, actorUserId) {
    const target = await prisma.user.findUnique({ where: { id: subjectUserId }, include: { ownedBusinesses: { select: { id: true } } } });
    if (!target)
        throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
    if (target.role === 'CUSTOMER' || target.role === 'ADMIN')
        throw new AppError(422, 'APPROVAL_NOT_APPLICABLE', 'Approval review applies to operator and staff roles');
    const fromStatus = target.approvalStatus;
    await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: target.id }, data: { approvalStatus: decision, approvalNote: reason || (decision === 'APPROVED' ? 'Approved by administrator' : 'Application rejected'), approvalReviewedAt: new Date(), approvalReviewedById: actorUserId } });
        if (target.role === 'BUSINESS_OWNER') {
            if (decision === 'APPROVED') {
                await tx.laundryBusiness.updateMany({ where: { ownerId: target.id, status: 'PENDING' }, data: { status: 'ACTIVE' } });
            }
            else {
                await tx.laundryBusiness.updateMany({ where: { ownerId: target.id, status: { not: 'SUSPENDED' } }, data: { status: 'SUSPENDED' } });
            }
        }
        if (target.role === 'DELIVERY_AGENT' && decision === 'REJECTED') {
            // Cancel unstarted assignments so other agents can be assigned; never delete task history.
            await tx.deliveryTask.updateMany({ where: { agentId: target.id, status: { in: ['ASSIGNED', 'ACCEPTED'] }, type: 'DELIVERY' }, data: { status: 'CANCELLED' } });
            const pickupTasks = await tx.deliveryTask.findMany({ where: { agentId: target.id, status: { in: ['ASSIGNED', 'ACCEPTED'] }, type: 'PICKUP' } });
            await tx.deliveryTask.updateMany({ where: { id: { in: pickupTasks.map(t => t.id) }, status: { in: ['ASSIGNED', 'ACCEPTED'] } }, data: { status: 'CANCELLED' } });
            for (const t of pickupTasks) {
                const o = await tx.order.findUnique({ where: { id: t.orderId } });
                if (o?.status === 'PICKUP_ASSIGNED') {
                    await tx.order.update({ where: { id: o.id }, data: { status: 'CONFIRMED' } });
                    await tx.orderStatusHistory.create({ data: { orderId: o.id, fromStatus: 'PICKUP_ASSIGNED', toStatus: 'CONFIRMED', changedById: actorUserId, note: 'Assigned agent approval revoked; reassignment required' } });
                }
            }
        }
        await tx.approvalAuditLog.create({ data: { subjectUserId: target.id, actorUserId, businessId: target.ownedBusinesses[0]?.id, action: 'APPROVAL_DECISION', fromStatus, toStatus: decision, reason: reason || null } });
    });
}
adminRouter.get('/approvals', ah(async (req, res) => {
    const status = req.query.status || 'PENDING';
    if (!['PENDING', 'APPROVED', 'REJECTED', 'ALL'].includes(status))
        throw new AppError(422, 'INVALID_APPROVAL_FILTER', 'Invalid approval status');
    const users = await prisma.user.findMany({
        where: { ...(status !== 'ALL' ? { approvalStatus: status } : {}), role: { in: ['DELIVERY_AGENT', 'BUSINESS_OWNER', 'STAFF'] } },
        include: { ownedBusinesses: { select: { id: true, name: true, status: true, city: true, phone: true } } },
        orderBy: { createdAt: 'asc' }, take: 200
    });
    const ids = users.map(u => u.id);
    const logs = ids.length ? await prisma.approvalAuditLog.findMany({ where: { subjectUserId: { in: ids } }, orderBy: { createdAt: 'desc' }, take: 1000 }) : [];
    const historyByUser = new Map();
    for (const log of logs) {
        const arr = historyByUser.get(log.subjectUserId) || [];
        if (arr.length < 10)
            arr.push(log);
        historyByUser.set(log.subjectUserId, arr);
    }
    const items = users.map(u => ({ ...publicUser(u), ownedBusinesses: u.ownedBusinesses, history: historyByUser.get(u.id) || [] }));
    res.json({ items, total: items.length });
}));
adminRouter.post('/approvals/:userId', validateBody(z.object({ decision: z.enum(['APPROVED', 'REJECTED']), reason: z.string().trim().min(2).max(300).optional() })), ah(async (req, res) => {
    await applyApprovalDecision(paramString(req.params.userId), req.body.decision, req.body.reason, req.auth.userId);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: paramString(req.params.userId) } });
    res.json({ user: publicUser(user) });
}));
adminRouter.get('/businesses', ah(async (req, res) => {
    const status = req.query.status;
    const items = await prisma.laundryBusiness.findMany({ where: status && status !== 'ALL' ? { status: status } : {}, include: { owner: { select: { id: true, name: true, email: true, phone: true, approvalStatus: true } }, _count: { select: { orders: true, services: true } } }, orderBy: { createdAt: 'desc' } });
    res.json({ items, total: items.length });
}));
adminRouter.patch('/businesses/:id', validateBody(z.object({ status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED']).optional(), commissionRate: z.number().min(0).max(0.5).optional(), isOpen: z.boolean().optional() })), ah(async (req, res) => {
    const id = paramString(req.params.id);
    if (req.body.status === 'ACTIVE') {
        const shop = await prisma.laundryBusiness.findUnique({ where: { id }, include: { owner: { select: { approvalStatus: true } } } });
        if (!shop || shop.owner.approvalStatus !== 'APPROVED')
            throw new AppError(409, 'OWNER_APPROVAL_REQUIRED', 'Approve the business owner before activating the business');
    }
    const business = await prisma.laundryBusiness.update({ where: { id }, data: req.body });
    res.json(business);
}));
adminRouter.get('/orders', ah(async (req, res) => {
    const { status, q } = req.query;
    const { page, limit, skip } = pageParams(req.query);
    const where = { ...(status && status !== 'ALL' ? { status: status } : {}), ...(q ? { OR: [{ orderNumber: { contains: q, mode: 'insensitive' } }, { business: { name: { contains: q, mode: 'insensitive' } } }] } : {}) };
    const [items, total] = await Promise.all([prisma.order.findMany({ where, include: orderInclude, orderBy: { createdAt: 'desc' }, skip, take: limit }), prisma.order.count({ where })]);
    res.json({ items, total, page, limit });
}));
adminRouter.post('/orders/:id/status', validateBody(z.object({ status: z.enum(['CONFIRMED', 'CANCELLED', 'REJECTED', 'RECEIVED_AT_LAUNDRY', 'WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY']), note: z.string().max(300).optional() })), ah(async (req, res) => {
    const order = await prisma.order.findUnique({ where: { id: paramString(req.params.id) } });
    if (!order)
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const updated = await prisma.$transaction(async (tx) => {
        const o = await changeOrderStatusInTx(tx, order.id, req.body.status, 'ADMIN', req.auth.userId, req.body.note || 'Updated by administrator');
        if (['CANCELLED', 'REJECTED'].includes(req.body.status)) {
            await tx.payment.updateMany({ where: { orderId: o.id, status: { in: ['PENDING', 'REQUIRES_ACTION', 'PROCESSING'] } }, data: { status: 'CANCELLED' } });
            await tx.deliveryTask.updateMany({ where: { orderId: o.id, status: { in: ['ASSIGNED', 'ACCEPTED'] } }, data: { status: 'CANCELLED' } });
        }
        return tx.order.findUniqueOrThrow({ where: { id: o.id }, include: orderInclude });
    });
    res.json(updated);
    if (['CONFIRMED'].includes(req.body.status))
        void emitStatusNotification(order.id, req.body.status);
}));
adminRouter.get('/payments', ah(async (req, res) => {
    const { status } = req.query;
    const items = await prisma.payment.findMany({ where: status && status !== 'ALL' ? { status: status } : {}, include: { customer: { select: { name: true, phone: true } }, order: { select: { orderNumber: true, status: true } } }, orderBy: { createdAt: 'desc' }, take: 200 });
    res.json({ items, total: items.length });
}));
adminRouter.post('/payments/:id/refund', validateBody(z.object({ reason: z.string().trim().min(3).max(200) })), ah(async (req, res) => {
    const payment = await prisma.payment.findUnique({ where: { id: paramString(req.params.id) } });
    if (!payment)
        throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
    res.json(await requestProviderRefund(payment, req.body.reason, req.auth.userId));
}));
adminRouter.get('/reports/revenue', ah(async (req, res) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const since = new Date(Date.now() - days * 86400_000);
    const [payments, completedOrders] = await Promise.all([
        prisma.payment.findMany({ where: { status: 'PAID', paidAt: { gte: since } }, include: { order: { select: { businessId: true, business: { select: { name: true } } } } } }),
        prisma.order.count({ where: { status: 'DELIVERED', completedAt: { gte: since } } })
    ]);
    const byDay = new Map(), byBusiness = new Map();
    for (const p of payments) {
        const d = p.paidAt.toISOString().slice(0, 10);
        byDay.set(d, (byDay.get(d) || 0) + Number(p.amount));
        const cur = byBusiness.get(p.order.businessId) || { name: p.order.business.name, revenue: 0 };
        cur.revenue += Number(p.amount);
        byBusiness.set(p.order.businessId, cur);
    }
    res.json({ periodDays: days, totalRevenue: Number(payments.reduce((s, p) => s + Number(p.amount), 0).toFixed(2)), completedOrders, daily: [...byDay.entries()].map(([date, revenue]) => ({ date, revenue: Number(revenue.toFixed(2)) })).sort((a, b) => a.date.localeCompare(b.date)), topBusinesses: [...byBusiness.values()].map(b => ({ ...b, revenue: Number(b.revenue.toFixed(2)) })).sort((a, b) => b.revenue - a.revenue).slice(0, 10) });
}));
adminRouter.get('/support', ah(async (_req, res) => {
    const items = await prisma.supportTicket.findMany({ include: { user: { select: { name: true, email: true, phone: true } } }, orderBy: { createdAt: 'desc' }, take: 200 });
    res.json({ items, total: items.length });
}));
adminRouter.patch('/support/:id', validateBody(z.object({ status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED']) })), ah(async (req, res) => {
    res.json(await prisma.supportTicket.update({ where: { id: paramString(req.params.id) }, data: { status: req.body.status } }));
}));
