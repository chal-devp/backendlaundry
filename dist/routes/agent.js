import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { AppError, ah } from '../lib/errors.js';
import { authenticate, requireRole, requireApprovedOperator } from '../middleware/auth.js';
import { paramString, validateBody } from '../middleware/validate.js';
import { orderInclude } from './orders.js';
import { changeOrderStatusInTx, emitStatusNotification } from '../services/orderFlow.js';
export const agentRouter = Router();
agentRouter.use(authenticate, requireRole('DELIVERY_AGENT'), requireApprovedOperator);
const taskInclude = { order: { include: orderInclude } };
agentRouter.get('/tasks', ah(async (req, res) => {
    const type = req.query.type;
    const status = req.query.status;
    const items = await prisma.deliveryTask.findMany({
        where: { agentId: req.auth.userId, ...(type ? { type: type } : {}), ...(status ? { status: status } : {}) },
        include: taskInclude, orderBy: { createdAt: 'desc' }
    });
    res.json({ items, total: items.length });
}));
agentRouter.get('/history', ah(async (req, res) => {
    const items = await prisma.deliveryTask.findMany({ where: { agentId: req.auth.userId, status: { in: ['COMPLETED', 'REJECTED', 'CANCELLED'] } }, include: taskInclude, orderBy: { updatedAt: 'desc' }, take: 100 });
    res.json({ items, total: items.length });
}));
async function ownedTask(userId, id) {
    const task = await prisma.deliveryTask.findFirst({ where: { id, agentId: userId }, include: { order: true } });
    if (!task)
        throw new AppError(404, 'TASK_NOT_FOUND', 'Assigned task not found');
    return task;
}
agentRouter.post('/tasks/:id/accept', ah(async (req, res) => {
    const task = await ownedTask(req.auth.userId, paramString(req.params.id));
    const claimed = await prisma.deliveryTask.updateMany({
        where: { id: task.id, agentId: req.auth.userId, status: 'ASSIGNED', order: { status: { notIn: ['CANCELLED', 'REJECTED', 'DELIVERED'] } } },
        data: { status: 'ACCEPTED', acceptedAt: new Date() }
    });
    if (!claimed.count)
        throw new AppError(409, 'TASK_NOT_ASSIGNABLE', 'Only a currently assigned open task can be accepted');
    res.json(await prisma.deliveryTask.findUniqueOrThrow({ where: { id: task.id }, include: taskInclude }));
}));
agentRouter.post('/tasks/:id/reject', validateBody(z.object({ reason: z.string().trim().min(2).max(240).default('Unavailable') })), ah(async (req, res) => {
    const task = await ownedTask(req.auth.userId, paramString(req.params.id));
    const updated = await prisma.$transaction(async (tx) => {
        const claimed = await tx.deliveryTask.updateMany({
            where: { id: task.id, agentId: req.auth.userId, status: { in: ['ASSIGNED', 'ACCEPTED'] } },
            data: { status: 'REJECTED', rejectedAt: new Date(), rejectionReason: req.body.reason }
        });
        if (!claimed.count)
            throw new AppError(409, 'TASK_NOT_REJECTABLE', 'This task can no longer be rejected');
        const fresh = await tx.deliveryTask.findUniqueOrThrow({ where: { id: task.id }, include: { order: true } });
        if (fresh.type === 'DELIVERY' && fresh.order.status === 'OUT_FOR_DELIVERY')
            throw new AppError(409, 'TASK_IN_TRANSIT', 'A delivery already in transit cannot be rejected');
        if (fresh.type === 'PICKUP' && fresh.order.status === 'PICKUP_ASSIGNED') {
            await changeOrderStatusInTx(tx, task.orderId, 'CONFIRMED', 'ADMIN', req.auth.userId, `Pickup task declined: ${req.body.reason}`, true);
        }
        return tx.deliveryTask.findUniqueOrThrow({ where: { id: task.id }, include: taskInclude });
    });
    res.json(updated);
}));
agentRouter.post('/tasks/:id/progress', validateBody(z.object({
    action: z.enum(['COLLECTED', 'START_DELIVERY', 'DELIVERED']), collectedCount: z.number().int().min(1).max(1000).optional(),
    recipientName: z.string().trim().min(2).max(80).optional(), deliveryNote: z.string().max(240).optional(),
    latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional()
})), ah(async (req, res) => {
    const task = await ownedTask(req.auth.userId, paramString(req.params.id));
    const { action } = req.body;
    const updatedTask = await prisma.$transaction(async (tx) => {
        if (action === 'COLLECTED') {
            if (task.type !== 'PICKUP' || !['ACCEPTED', 'IN_PROGRESS'].includes(task.status))
                throw new AppError(409, 'INVALID_TASK_STATE', 'Accept the pickup task before confirming collection');
            await changeOrderStatusInTx(tx, task.orderId, 'PICKED_UP', 'DELIVERY_AGENT', req.auth.userId, 'Clothes collected from customer', true);
            await tx.deliveryTask.update({ where: { id: task.id }, data: { status: 'COMPLETED', completedAt: new Date(), collectedCount: req.body.collectedCount } });
        }
        else if (action === 'START_DELIVERY') {
            if (task.type !== 'DELIVERY' || task.status !== 'ACCEPTED')
                throw new AppError(409, 'INVALID_TASK_STATE', 'Accept the delivery task before starting delivery');
            await changeOrderStatusInTx(tx, task.orderId, 'OUT_FOR_DELIVERY', 'DELIVERY_AGENT', req.auth.userId, 'Agent started delivery', true);
            await tx.deliveryTask.update({ where: { id: task.id }, data: { status: 'IN_PROGRESS' } });
        }
        else {
            if (task.type !== 'DELIVERY' || !['ACCEPTED', 'IN_PROGRESS'].includes(task.status))
                throw new AppError(409, 'INVALID_TASK_STATE', 'Delivery task is not active');
            await changeOrderStatusInTx(tx, task.orderId, 'DELIVERED', 'DELIVERY_AGENT', req.auth.userId, req.body.deliveryNote || 'Delivered to customer', true);
            await tx.deliveryTask.update({ where: { id: task.id }, data: { status: 'COMPLETED', completedAt: new Date(), recipientName: req.body.recipientName, deliveryNote: req.body.deliveryNote } });
            const codPayments = await tx.payment.findMany({ where: { orderId: task.orderId, method: 'CASH_ON_DELIVERY', status: 'PENDING' } });
            for (const p of codPayments) {
                await tx.payment.update({ where: { id: p.id }, data: { status: 'PAID', paidAt: new Date(), confirmedById: req.auth.userId } });
                await tx.paymentTransaction.create({ data: { paymentId: p.id, provider: 'CASH', type: 'CASH_COLLECTION', status: 'CONFIRMED', payload: { collectedByAgent: req.auth.userId } } });
            }
        }
        if (req.body.latitude !== undefined && req.body.longitude !== undefined) {
            await tx.agentLocation.upsert({ where: { agentId: req.auth.userId }, create: { agentId: req.auth.userId, latitude: req.body.latitude, longitude: req.body.longitude }, update: { latitude: req.body.latitude, longitude: req.body.longitude } });
        }
        return tx.deliveryTask.findUniqueOrThrow({ where: { id: task.id }, include: taskInclude });
    });
    if (action === 'COLLECTED')
        await emitStatusNotification(task.orderId, 'PICKED_UP');
    if (action === 'START_DELIVERY')
        await emitStatusNotification(task.orderId, 'OUT_FOR_DELIVERY');
    if (action === 'DELIVERED')
        await emitStatusNotification(task.orderId, 'DELIVERED');
    res.json(updatedTask);
}));
agentRouter.post('/location', validateBody(z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().min(0).optional() })), ah(async (req, res) => {
    const loc = await prisma.agentLocation.upsert({ where: { agentId: req.auth.userId }, create: { agentId: req.auth.userId, ...req.body }, update: { ...req.body, updatedAt: new Date() } });
    res.json(loc);
}));
agentRouter.get('/earnings', ah(async (req, res) => {
    const completed = await prisma.deliveryTask.findMany({ where: { agentId: req.auth.userId, status: 'COMPLETED' }, orderBy: { completedAt: 'desc' } });
    const totalEarnings = completed.reduce((sum, t) => sum + Number(t.earnings), 0);
    const now = Date.now();
    const last30 = completed.filter(t => t.completedAt && now - t.completedAt.getTime() <= 30 * 86400_000);
    const byDay = new Map();
    for (const t of last30) {
        const key = t.completedAt.toISOString().slice(0, 10);
        byDay.set(key, Number(((byDay.get(key) || 0) + Number(t.earnings)).toFixed(2)));
    }
    res.json({ totalEarnings: Number(totalEarnings.toFixed(2)), completedTasks: completed.length, last30DaysEarnings: Number(last30.reduce((s, t) => s + Number(t.earnings), 0).toFixed(2)), currency: 'ETB', daily: Object.entries(byDay).map(([date, amount]) => ({ date, amount })).reverse(), recent: completed.slice(0, 20) });
}));
