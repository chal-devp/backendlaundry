import { Router, raw } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { AppError, ah } from '../lib/errors.js';
import { env } from '../config.js';
import crypto from 'node:crypto';
import { authenticate, requireRole } from '../middleware/auth.js';
import { paramString, validateBody, pageParams } from '../middleware/validate.js';
import { applyVerifiedProviderCallback, initiateProviderPayment, markInitiationFailureIfStillProcessing, verifyCbeBirrCallback, verifyTelebirrCallback } from '../services/payments.js';
export const paymentWebhooksRouter = Router();
paymentWebhooksRouter.post('/telebirr', raw({ type: '*/*', limit: '256kb' }), ah(async (req, res) => {
    const body = verifyTelebirrCallback(Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body)));
    res.json(await applyVerifiedProviderCallback('TELEBIRR', body));
}));
paymentWebhooksRouter.post('/cbe-birr', raw({ type: '*/*', limit: '256kb' }), ah(async (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body));
    const body = verifyCbeBirrCallback(buf, req.headers['x-cbe-signature']);
    res.json(await applyVerifiedProviderCallback('CBE_BIRR', body));
}));
export const paymentsRouter = Router();
paymentsRouter.use(authenticate);
const paymentInclude = { order: { select: { id: true, orderNumber: true, status: true, business: { select: { id: true, name: true } } } }, transactions: { orderBy: { createdAt: 'desc' }, take: 10 } };
async function paymentAccess(userId, role, paymentId) {
    const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { order: { include: { business: true, tasks: true } } } });
    if (!payment)
        return null;
    if (role === 'ADMIN' || payment.customerId === userId)
        return payment;
    if ((role === 'BUSINESS_OWNER' && payment.order.business.ownerId === userId) ||
        (role === 'STAFF' && await prisma.businessStaff.findFirst({ where: { businessId: payment.order.businessId, userId, isActive: true } })) ||
        (role === 'DELIVERY_AGENT' && payment.order.tasks.some(t => t.agentId === userId)))
        return payment;
    return null;
}
paymentsRouter.get('/', ah(async (req, res) => {
    const { page, limit, skip } = pageParams(req.query);
    const where = req.auth.role === 'CUSTOMER' ? { customerId: req.auth.userId } :
        req.auth.role === 'DELIVERY_AGENT' ? { order: { tasks: { some: { agentId: req.auth.userId } } } } :
            req.auth.role === 'BUSINESS_OWNER' ? { order: { business: { ownerId: req.auth.userId } } } :
                req.auth.role === 'STAFF' ? { order: { business: { staff: { some: { userId: req.auth.userId, isActive: true } } } } } : {};
    const [items, total] = await Promise.all([
        prisma.payment.findMany({ where, include: paymentInclude, orderBy: { createdAt: 'desc' }, skip, take: limit }),
        prisma.payment.count({ where })
    ]);
    res.json({ items, total, page, limit });
}));
paymentsRouter.post('/initiate', requireRole('CUSTOMER'), validateBody(z.object({ orderId: z.string().uuid(), method: z.enum(['CASH_ON_DELIVERY', 'TELEBIRR', 'CBE_BIRR']).optional(), idempotencyKey: z.string().min(8).max(80).optional() })), ah(async (req, res) => {
    const userId = req.auth.userId;
    const orderPre = await prisma.order.findFirst({ where: { id: req.body.orderId, customerId: userId } });
    if (!orderPre)
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (['CANCELLED', 'REJECTED'].includes(orderPre.status))
        throw new AppError(409, 'ORDER_CANCELLED', 'Cannot pay for a cancelled or rejected order');
    const method = req.body.method || orderPre.paymentMethod;
    const clientKey = req.body.idempotencyKey;
    const checkKeyReplay = async (finder) => {
        if (!clientKey)
            return null;
        const existing = await finder(clientKey);
        if (!existing)
            return null;
        if (existing.customerId !== userId || existing.orderId !== orderPre.id || (req.body.method && existing.method !== req.body.method)) {
            throw new AppError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency key does not match the original payment request');
        }
        return existing;
    };
    // Fast-path idempotent replay: a completed/ready/pending result is returned without another provider call.
    const preReplay = await checkKeyReplay(k => prisma.payment.findUnique({ where: { idempotencyKey: k } }));
    if (preReplay) {
        if (preReplay.status === 'PROCESSING') {
            const ageMs = Date.now() - new Date(preReplay.updatedAt).getTime();
            if (ageMs < env.PAYMENT_ATTEMPT_TIMEOUT_SECONDS * 1000)
                throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'Payment is already being processed. Please wait a few seconds and check status.');
        }
        else
            return res.json(preReplay);
    }
    let outcome;
    try {
        outcome = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw `SELECT "id" FROM "Order" WHERE "id" = ${orderPre.id} FOR UPDATE`;
            const order = await tx.order.findUniqueOrThrow({ where: { id: orderPre.id } });
            if (order.customerId !== userId)
                throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
            if (['CANCELLED', 'REJECTED'].includes(order.status))
                throw new AppError(409, 'ORDER_CANCELLED', 'Cannot pay for a cancelled or rejected order');
            const paid = await tx.payment.findFirst({ where: { orderId: order.id, status: 'PAID' }, orderBy: { paidAt: 'desc' } });
            if (paid)
                return { payment: paid, callGateway: false };
            const inTxReplay = await checkKeyReplay(k => tx.payment.findUnique({ where: { idempotencyKey: k } }));
            if (inTxReplay) {
                if (inTxReplay.status === 'PROCESSING')
                    throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'Payment is already being processed');
                return { payment: inTxReplay, callGateway: false };
            }
            const active = (await tx.payment.findMany({ where: { orderId: order.id, status: { in: ['PENDING', 'PROCESSING', 'REQUIRES_ACTION'] } }, orderBy: { createdAt: 'desc' } })).slice();
            const timeoutMs = env.PAYMENT_ATTEMPT_TIMEOUT_SECONDS * 1000;
            const stillActive = [];
            for (const row of active) {
                if (row.status === 'PROCESSING' && Date.now() - new Date(row.updatedAt).getTime() >= timeoutMs) {
                    await tx.payment.updateMany({ where: { id: row.id, status: 'PROCESSING' }, data: { status: 'FAILED', failureReason: 'Payment initiation timed out before provider response; attempt retired' } });
                    await tx.paymentTransaction.create({ data: { paymentId: row.id, provider: row.method, type: 'TIMEOUT_RECOVERY', status: 'TIMED_OUT' } });
                }
                else
                    stillActive.push(row);
            }
            const processing = stillActive.find(r => r.status === 'PROCESSING');
            if (processing)
                throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'Payment is already being processed. Please check its status shortly.');
            if (method === 'CASH_ON_DELIVERY') {
                const cod = stillActive.find(r => r.method === 'CASH_ON_DELIVERY');
                if (cod)
                    return { payment: cod, callGateway: false };
                if (stillActive.some(r => r.method !== 'CASH_ON_DELIVERY' && r.status === 'REQUIRES_ACTION')) {
                    throw new AppError(409, 'PAYMENT_METHOD_CONFLICT', 'An online checkout is already open for this order; complete or cancel it before switching to cash');
                }
                if (stillActive.length)
                    await tx.payment.updateMany({ where: { id: { in: stillActive.map(r => r.id) }, status: { in: ['PENDING', 'REQUIRES_ACTION'] } }, data: { status: 'CANCELLED' } });
                const created = await tx.payment.create({ data: { orderId: order.id, customerId: userId, method, amount: order.total, currency: order.currency, status: 'PENDING', idempotencyKey: clientKey || crypto.randomUUID() } });
                return { payment: created, callGateway: false };
            }
            const readyCheckout = stillActive.find(r => r.status === 'REQUIRES_ACTION' && r.checkoutUrl && r.method === method);
            if (readyCheckout)
                return { payment: readyCheckout, callGateway: false };
            const legacyPending = stillActive.find(r => r.status === 'PENDING' && r.method === method && !r.checkoutUrl);
            if (legacyPending) {
                const claimed = await tx.payment.updateMany({ where: { id: legacyPending.id, status: 'PENDING' }, data: { status: 'PROCESSING' } });
                if (!claimed.count)
                    throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'Payment is already being processed');
                const claimedRow = await tx.payment.findUniqueOrThrow({ where: { id: legacyPending.id } });
                return { payment: claimedRow, callGateway: true };
            }
            // Cancel stale checkout URLs for a different requested method under the same order lock before inserting replacement.
            const staleReady = stillActive.filter(r => r.status === 'REQUIRES_ACTION');
            if (staleReady.length)
                await tx.payment.updateMany({ where: { id: { in: staleReady.map(r => r.id) }, status: 'REQUIRES_ACTION' }, data: { status: 'CANCELLED' } });
            const created = await tx.payment.create({ data: { orderId: order.id, customerId: userId, method, amount: order.total, currency: order.currency, status: 'PROCESSING', idempotencyKey: clientKey || crypto.randomUUID() } });
            return { payment: created, callGateway: true };
        });
    }
    catch (e) {
        if (e?.code === 'P2002') {
            // Concurrent unique constraint hit: re-read winner and never leak 500 or duplicate provider calls.
            const existing = clientKey ? await prisma.payment.findUnique({ where: { idempotencyKey: clientKey } }) : null;
            if (existing && existing.customerId === userId && existing.orderId === orderPre.id)
                return res.json(existing);
            const active = await prisma.payment.findFirst({ where: { orderId: orderPre.id, status: { in: ['PENDING', 'PROCESSING', 'REQUIRES_ACTION'] } }, orderBy: { createdAt: 'desc' } });
            if (active && active.status !== 'PROCESSING')
                return res.json(active);
            throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'A payment attempt is already active for this order');
        }
        throw e;
    }
    if (!outcome.callGateway)
        return res.json(outcome.payment);
    try {
        const result = await initiateProviderPayment({ ...outcome.payment, order: { orderNumber: orderPre.orderNumber } });
        return res.json(result);
    }
    catch (e) {
        const fresh = await markInitiationFailureIfStillProcessing(outcome.payment.id, e.message);
        if (fresh.status === 'PAID')
            return res.json(fresh); // callback won the race during provider HTTP request
        throw e;
    }
}));
paymentsRouter.get('/:id', ah(async (req, res) => {
    const access = await paymentAccess(req.auth.userId, req.auth.role, paramString(req.params.id));
    if (!access)
        throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: access.id }, include: paymentInclude });
    res.json(payment);
}));
paymentsRouter.post('/:id/confirm-cash', requireRole('BUSINESS_OWNER', 'STAFF', 'ADMIN'), ah(async (req, res) => {
    const access = await paymentAccess(req.auth.userId, req.auth.role, paramString(req.params.id));
    if (!access)
        throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
    if (access.method !== 'CASH_ON_DELIVERY')
        throw new AppError(400, 'NOT_CASH_PAYMENT', 'Only cash payments can be confirmed as cash');
    if (req.auth.role === 'STAFF') {
        const permission = await prisma.businessStaff.findFirst({ where: { businessId: access.order.businessId, userId: req.auth.userId, isActive: true, canManageOrders: true }, select: { id: true } });
        if (!permission)
            throw new AppError(403, 'FORBIDDEN', 'You do not have order/cash management permission');
    }
    if (access.order.status !== 'DELIVERED')
        throw new AppError(409, 'ORDER_NOT_DELIVERED', 'Cash can be confirmed after delivery is completed');
    const updated = await prisma.$transaction(async (tx) => {
        const claim = await tx.payment.updateMany({ where: { id: access.id, status: 'PENDING', method: 'CASH_ON_DELIVERY' }, data: { status: 'PAID', paidAt: new Date(), confirmedById: req.auth.userId } });
        if (!claim.count) {
            const current = await tx.payment.findUniqueOrThrow({ where: { id: access.id } });
            if (current.status === 'PAID')
                return current;
            throw new AppError(409, 'PAYMENT_NOT_PENDING', `Cash payment in status ${current.status} cannot be confirmed`);
        }
        await tx.paymentTransaction.create({ data: { paymentId: access.id, provider: 'CASH', type: 'CASH_COLLECTION', status: 'CONFIRMED', payload: { confirmedBy: req.auth.userId } } });
        return tx.payment.findUniqueOrThrow({ where: { id: access.id } });
    });
    res.json(updated);
}));
paymentsRouter.get('/:id/receipt', ah(async (req, res) => {
    const access = await paymentAccess(req.auth.userId, req.auth.role, paramString(req.params.id));
    if (!access || access.status !== 'PAID')
        throw new AppError(409, 'RECEIPT_NOT_READY', 'A digital receipt is issued only after verified payment');
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: access.id }, include: { customer: { select: { name: true, phone: true, email: true } }, order: { include: { business: true, items: true } } } });
    res.json({
        receiptNumber: `LGO-R-${payment.id.slice(0, 8).toUpperCase()}`, issuedAt: payment.paidAt,
        customer: payment.customer, laundry: { name: payment.order.business.name, phone: payment.order.business.phone, address: payment.order.business.addressLine },
        order: { id: payment.order.id, orderNumber: payment.order.orderNumber, items: payment.order.items },
        payment: { method: payment.method, status: payment.status, amount: payment.amount, currency: payment.currency, paidAt: payment.paidAt, providerRef: payment.providerRef }
    });
}));
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
paymentsRouter.get('/:id/receipt.html', ah(async (req, res) => {
    const access = await paymentAccess(req.auth.userId, req.auth.role, paramString(req.params.id));
    if (!access || access.status !== 'PAID')
        throw new AppError(409, 'RECEIPT_NOT_READY', 'A digital receipt is issued only after verified payment');
    const p = await prisma.payment.findUniqueOrThrow({ where: { id: access.id }, include: { customer: true, order: { include: { business: true, items: true } } } });
    const rows = p.order.items.map(i => `<tr><td>${esc(i.serviceName)} (${esc(i.clothingCategory)})</td><td>${i.unit === 'PER_KG' ? esc(i.weightKg) + ' kg' : esc(i.quantity)}</td><td>${Number(i.lineTotal).toFixed(2)}</td></tr>`).join('');
    res.type('html').setHeader('Content-Disposition', `inline; filename="LaundryGo-Receipt-${p.id.slice(0, 8)}.html"`).send(`<!doctype html><html><head><meta charset="utf-8"><title>LaundryGo Receipt</title><style>body{font:15px system-ui;max-width:680px;margin:40px auto;color:#123b38}h1{color:#00554b}table{width:100%;border-collapse:collapse}td,th{padding:10px;border-bottom:1px solid #ddd;text-align:left}.total{font-size:22px;font-weight:bold;margin-top:20px}</style></head><body><h1>LaundryGo Receipt</h1><p>Receipt LGO-R-${p.id.slice(0, 8).toUpperCase()} · Paid ${p.paidAt?.toISOString()}</p><p><b>${esc(p.customer.name)}</b><br>${esc(p.order.business.name)} · Order ${esc(p.order.orderNumber)}</p><table><tr><th>Service</th><th>Amount</th><th>ETB</th></tr>${rows}</table><p>Paid via ${esc(p.method)} · Ref ${esc(p.providerRef || 'COD')}</p><p class="total">Total: ${Number(p.amount).toFixed(2)} ${p.currency}</p></body></html>`);
}));
