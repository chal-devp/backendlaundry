import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { env } from '../config.js';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../lib/errors.js';
import { sanitizePayload } from '../lib/serializers.js';
import { canonicalFields, hmacSha256Hex, signTelebirrFields, timingSafeEqualString, verifyTelebirrSignature } from '../lib/paymentCrypto.js';
import { SETTLEABLE_PAYMENT_STATUSES } from '../domain/paymentState.js';
const cfg = (key) => {
    const v = process.env[key] ?? env[key];
    return v === undefined || v === null ? undefined : String(v);
};
function callbackPath(method) { return method === 'TELEBIRR' ? 'telebirr' : 'cbe-birr'; }
function extractCheckoutUrl(body) {
    const data = body.data;
    const candidates = [body.checkoutUrl, body.paymentUrl, body.toPayUrl, body.url, data?.checkoutUrl, data?.toPayUrl, data?.paymentUrl];
    return candidates.find(v => typeof v === 'string' && /^https:\/\//i.test(v));
}
async function postProvider(url, payload) {
    const timeoutMs = Number(cfg('PAYMENT_HTTP_TIMEOUT_MS') || env.PAYMENT_HTTP_TIMEOUT_MS);
    try {
        const response = await fetch(url, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs)
        });
        const text = await response.text();
        let json;
        try {
            json = JSON.parse(text);
        }
        catch {
            json = { raw: text.slice(0, 300) };
        }
        if (!response.ok)
            throw new AppError(502, 'PAYMENT_PROVIDER_REJECTED', `Payment gateway returned HTTP ${response.status}`);
        return json;
    }
    catch (e) {
        if (e instanceof AppError)
            throw e;
        const name = e?.name || '';
        if (name === 'TimeoutError' || name === 'AbortError') {
            throw new AppError(504, 'PAYMENT_PROVIDER_TIMEOUT', 'Payment gateway timed out. No payment was marked successful; check status before retrying.');
        }
        throw new AppError(502, 'PAYMENT_PROVIDER_UNREACHABLE', 'Payment gateway could not be reached. No payment was marked successful.');
    }
}
export async function initiateProviderPayment(payment) {
    const amount = Number(payment.amount).toFixed(2);
    const notifyUrl = `${(cfg('PUBLIC_BASE_URL') || env.PUBLIC_BASE_URL).replace(/\/$/, '')}/api/v1/payments/webhooks/${callbackPath(payment.method)}`;
    const returnUrl = cfg('PAYMENT_RETURN_URL') || env.PAYMENT_RETURN_URL;
    const outTradeNo = payment.id;
    if (payment.method === 'TELEBIRR') {
        const privateKey = cfg('TELEBIRR_PRIVATE_KEY');
        if (!cfg('TELEBIRR_CHECKOUT_URL') || !cfg('TELEBIRR_APP_ID') || !cfg('TELEBIRR_SHORT_CODE') || !cfg('TELEBIRR_MERCHANT_CODE') || !privateKey) {
            throw new AppError(503, 'TELEBIRR_NOT_CONFIGURED', 'Telebirr gateway credentials are not configured. Your order is saved and no payment was charged.');
        }
        const fields = {
            appid: cfg('TELEBIRR_APP_ID'), merchatcode: cfg('TELEBIRR_MERCHANT_CODE'), nonce: crypto.randomBytes(16).toString('hex'),
            notify_url: notifyUrl, out_trade_no: outTradeNo, receive_name: 'LaundryGo', return_url: returnUrl,
            short_code: cfg('TELEBIRR_SHORT_CODE'), subject: `LaundryGo ${payment.order?.orderNumber ?? payment.orderId}`,
            timeout_express: cfg('TELEBIRR_GATEWAY_TIMEOUT') || env.TELEBIRR_GATEWAY_TIMEOUT, timestamp: String(Date.now()),
            total_amount: amount, trade_type: 'CheckoutPayment'
        };
        let payload;
        try {
            payload = { ...fields, sign: signTelebirrFields(fields, privateKey), sign_type: 'RSA' };
        }
        catch {
            throw new AppError(503, 'TELEBIRR_KEY_INVALID', 'Telebirr private key could not be parsed. Configure a valid PKCS#8 or PKCS#1 PEM key.');
        }
        await prisma.paymentTransaction.create({ data: { paymentId: payment.id, provider: 'TELEBIRR', type: 'INITIATION', status: 'REQUESTED', payload: { outTradeNo, amount, currency: payment.currency } } });
        const response = await postProvider(cfg('TELEBIRR_CHECKOUT_URL'), payload);
        const checkoutUrl = extractCheckoutUrl(response);
        if (!checkoutUrl) {
            await prisma.payment.updateMany({ where: { id: payment.id, status: 'PROCESSING' }, data: { status: 'FAILED', failureReason: 'Gateway response did not contain an HTTPS checkout URL' } });
            await prisma.paymentTransaction.create({ data: { paymentId: payment.id, provider: 'TELEBIRR', type: 'INITIATION', status: 'INVALID_RESPONSE' } });
            throw new AppError(502, 'TELEBIRR_RESPONSE_INVALID', 'Telebirr did not return a checkout URL. No successful payment was recorded.');
        }
        // Conditional status write: a concurrent verified callback may already have marked this payment PAID.
        await prisma.payment.updateMany({ where: { id: payment.id, status: 'PROCESSING' }, data: { status: 'REQUIRES_ACTION', checkoutUrl, providerPayload: sanitizePayload(response), failureReason: null } });
        return prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    }
    if (payment.method === 'CBE_BIRR') {
        const secret = cfg('CBE_BIRR_SECRET_KEY');
        if (!cfg('CBE_BIRR_CHECKOUT_URL') || !cfg('CBE_BIRR_MERCHANT_ID') || !cfg('CBE_BIRR_TERMINAL_ID') || !secret) {
            throw new AppError(503, 'CBE_BIRR_NOT_CONFIGURED', 'CBE Birr gateway credentials are not configured. Your order is saved and no payment was charged.');
        }
        const fields = {
            merchantId: cfg('CBE_BIRR_MERCHANT_ID'), terminalId: cfg('CBE_BIRR_TERMINAL_ID'), outTradeNo,
            amount, currency: payment.currency, returnUrl, notifyUrl, nonce: crypto.randomUUID(), timestamp: String(Date.now())
        };
        const signature = hmacSha256Hex(secret, canonicalFields(fields));
        await prisma.paymentTransaction.create({ data: { paymentId: payment.id, provider: 'CBE_BIRR', type: 'INITIATION', status: 'REQUESTED', payload: { outTradeNo, amount, currency: payment.currency } } });
        const response = await postProvider(cfg('CBE_BIRR_CHECKOUT_URL'), { ...fields, signature });
        const checkoutUrl = extractCheckoutUrl(response);
        if (!checkoutUrl) {
            await prisma.payment.updateMany({ where: { id: payment.id, status: 'PROCESSING' }, data: { status: 'FAILED', failureReason: 'Gateway response did not contain an HTTPS checkout URL' } });
            throw new AppError(502, 'CBE_BIRR_RESPONSE_INVALID', 'CBE Birr did not return a checkout URL. No successful payment was recorded.');
        }
        await prisma.payment.updateMany({ where: { id: payment.id, status: 'PROCESSING' }, data: { status: 'REQUIRES_ACTION', checkoutUrl, providerPayload: sanitizePayload(response), failureReason: null } });
        return prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    }
    throw new AppError(400, 'INVALID_PAYMENT_METHOD', 'Cash on delivery does not use an online checkout');
}
/** Route-level failure handler: never downgrade a payment that became PAID concurrently. */
export async function markInitiationFailureIfStillProcessing(paymentId, reason) {
    await prisma.payment.updateMany({ where: { id: paymentId, status: 'PROCESSING' }, data: { status: 'FAILED', failureReason: reason.slice(0, 300) } });
    return prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
}
export function verifyTelebirrCallback(rawBody) {
    let body;
    try {
        body = JSON.parse(rawBody.toString('utf8'));
    }
    catch {
        throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
    }
    const publicKey = cfg('TELEBIRR_PUBLIC_KEY');
    if (!publicKey)
        throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'Telebirr webhook public key is not configured');
    const signature = String(body.sign ?? body.signature ?? '');
    const fields = {};
    for (const [k, v] of Object.entries(body))
        if (typeof v === 'string' || typeof v === 'number')
            fields[k] = String(v);
    if (!verifyTelebirrSignature(fields, signature, publicKey))
        throw new AppError(401, 'INVALID_SIGNATURE', 'Telebirr signature verification failed');
    return body;
}
export function verifyCbeBirrCallback(rawBody, signatureHeader) {
    const secret = cfg('CBE_BIRR_CALLBACK_SECRET') || cfg('CBE_BIRR_SECRET_KEY');
    if (!secret)
        throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'CBE Birr callback secret is not configured');
    let body;
    try {
        body = JSON.parse(rawBody.toString('utf8'));
    }
    catch {
        throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
    }
    const expected = hmacSha256Hex(secret, rawBody);
    const provided = String(signatureHeader || body.signature || '');
    if (!timingSafeEqualString(expected, provided))
        throw new AppError(401, 'INVALID_SIGNATURE', 'CBE Birr signature verification failed');
    return body;
}
const SUCCESS_STATUSES = new Set(['SUCCESS', 'TRADE_SUCCESS', 'PAID', 'COMPLETED']);
const FAILURE_STATUSES = new Set(['FAIL', 'FAILED', 'TRADE_FAILED', 'PAYMENT_FAILED', 'CANCELLED', 'CANCELED', 'CLOSED']);
async function safeCallbackAudit(paymentId, provider, type, status, body) {
    await prisma.paymentTransaction.create({ data: { paymentId, provider, type, status, payload: sanitizePayload(body) } }).catch(() => undefined);
}
export async function applyVerifiedProviderCallback(provider, body) {
    const outTradeNo = String(body.out_trade_no ?? body.outTradeNo ?? '').trim();
    if (!outTradeNo)
        throw new AppError(400, 'INVALID_CALLBACK_REFERENCE', 'Payment order reference is required');
    const statusText = String(body.trade_status ?? body.tradeStatus ?? body.status ?? '').toUpperCase().replace(/\s+/g, '_');
    const externalRaw = body.transaction_id ?? body.transactionId ?? body.payment_order_id;
    const externalId = externalRaw !== undefined && externalRaw !== null ? String(externalRaw).trim() : '';
    const payment = await prisma.payment.findUnique({ where: { id: outTradeNo }, include: { order: true } });
    if (!payment || payment.method !== provider)
        throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Matching payment not found');
    // Merchant identity checks when the signed provider payload includes merchant fields.
    const merchantChecks = provider === 'TELEBIRR'
        ? [[body.appid, cfg('TELEBIRR_APP_ID')], [body.short_code, cfg('TELEBIRR_SHORT_CODE')], [body.merchatcode, cfg('TELEBIRR_MERCHANT_CODE')]]
        : [[body.merchantId ?? body.merchant_id, cfg('CBE_BIRR_MERCHANT_ID')]];
    for (const [received, configured] of merchantChecks) {
        if (received !== undefined && String(received) !== '' && configured && String(received) !== configured) {
            await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'REJECTED_MERCHANT_MISMATCH', body);
            throw new AppError(400, 'PAYMENT_MERCHANT_MISMATCH', 'Callback merchant identity does not match configured merchant');
        }
    }
    const currencyRaw = body.currency ?? body.currency_code;
    if (currencyRaw !== undefined && String(currencyRaw).toUpperCase() !== payment.currency.toUpperCase()) {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'REJECTED_CURRENCY_MISMATCH', body);
        throw new AppError(422, 'PAYMENT_CURRENCY_MISMATCH', 'Callback currency does not match payment currency');
    }
    const amountRaw = body.total_amount ?? body.totalAmount ?? body.amount;
    const amountNum = Number(amountRaw);
    const amountMatches = amountRaw !== undefined && Number.isFinite(amountNum) && new Prisma.Decimal(amountNum).toDecimalPlaces(2).equals(new Prisma.Decimal(payment.amount).toDecimalPlaces(2));
    const isSuccess = SUCCESS_STATUSES.has(statusText);
    const isFailure = FAILURE_STATUSES.has(statusText);
    if (!isSuccess && !isFailure) {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'NON_TERMINAL_IGNORED', body);
        return { received: true, updated: false, reason: 'NON_TERMINAL_STATUS' };
    }
    if (isFailure) {
        if (payment.status === 'PAID') {
            await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'IGNORED_AFTER_PAID', body);
            return { received: true, updated: false, reason: 'ALREADY_PAID' };
        }
        const changed = await prisma.payment.updateMany({ where: { id: payment.id, status: { in: SETTLEABLE_PAYMENT_STATUSES } }, data: { status: 'FAILED', failureReason: 'Provider reported an unsuccessful payment' } });
        await safeCallbackAudit(payment.id, provider, 'CALLBACK', changed.count ? 'VERIFIED_FAILURE' : 'DUPLICATE_OR_IGNORED_FAILURE', body);
        return { received: true, updated: changed.count > 0 };
    }
    if (!amountMatches || !Number.isFinite(amountNum)) {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'REJECTED_AMOUNT_MISMATCH', body);
        return { received: true, updated: false, reason: 'AMOUNT_MISMATCH' };
    }
    if (!externalId) {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'REJECTED_MISSING_REFERENCE', body);
        throw new AppError(422, 'MISSING_PROVIDER_REFERENCE', 'Successful callback is missing a provider transaction reference');
    }
    if (payment.order.status === 'CANCELLED' || payment.order.status === 'REJECTED' || payment.status === 'CANCELLED' || payment.status === 'REFUNDED' || payment.status === 'REFUND_PROCESSING') {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'REJECTED_INACTIVE_ORDER_OR_PAYMENT', body);
        return { received: true, updated: false, reason: 'PAYMENT_NO_LONGER_SETTLEABLE' };
    }
    const outcome = await prisma.$transaction(async (tx) => {
        // Serialize settlement on the payment row; re-check replay references inside the lock.
        await tx.$queryRaw `SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`;
        const fresh = await tx.payment.findUniqueOrThrow({ where: { id: payment.id }, include: { order: true } });
        const dedupeKey = `${provider}:${externalId}`;
        const seenTx = await tx.paymentTransaction.findUnique({ where: { externalId: dedupeKey } });
        const otherPaid = await tx.payment.findFirst({ where: { providerRef: externalId, id: { not: fresh.id } }, select: { id: true } });
        if (otherPaid || (seenTx && seenTx.paymentId !== fresh.id))
            return 'REPLAY';
        if (fresh.status === 'PAID' || seenTx?.paymentId === fresh.id)
            return 'DUPLICATE';
        if (fresh.order.status === 'CANCELLED' || fresh.order.status === 'REJECTED' || !SETTLEABLE_PAYMENT_STATUSES.includes(fresh.status))
            return 'NOT_SETTLEABLE';
        await tx.payment.update({
            where: { id: fresh.id },
            data: { status: 'PAID', paidAt: new Date(), providerRef: externalId, confirmedById: null, failureReason: null }
        });
        await tx.paymentTransaction.create({
            data: { paymentId: fresh.id, provider, externalId: dedupeKey, type: 'CALLBACK', status: 'VERIFIED_SUCCESS', payload: sanitizePayload(body) }
        });
        return 'SETTLED';
    });
    if (outcome === 'REPLAY') {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK_REPLAY', 'REJECTED_REPLAYED_PROVIDER_TRANSACTION', body);
        throw new AppError(409, 'REPLAYED_PROVIDER_TRANSACTION', 'Provider transaction reference was already associated with another payment');
    }
    if (outcome === 'DUPLICATE') {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK_DUPLICATE', 'DUPLICATE_ACKNOWLEDGED', body);
        return { received: true, updated: false, duplicate: true };
    }
    if (outcome === 'NOT_SETTLEABLE') {
        await safeCallbackAudit(payment.id, provider, 'CALLBACK', 'REJECTED_INACTIVE_PAYMENT', body);
        return { received: true, updated: false, reason: 'PAYMENT_NO_LONGER_SETTLEABLE' };
    }
    return { received: true, updated: true };
}
export async function requestProviderRefund(payment, reason, actorUserId) {
    const claim = await prisma.payment.updateMany({ where: { id: payment.id, status: 'PAID' }, data: { status: 'REFUND_PROCESSING' } });
    if (!claim.count) {
        const current = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
        if (current.status === 'REFUNDED')
            return current; // idempotent already-refunded replay
        if (current.status === 'REFUND_PROCESSING')
            throw new AppError(409, 'REFUND_IN_PROGRESS', 'A refund is already being processed for this payment');
        throw new AppError(409, 'PAYMENT_NOT_PAID', 'Only a paid transaction can be refunded');
    }
    if (payment.method === 'CASH_ON_DELIVERY') {
        const updated = await prisma.payment.updateMany({ where: { id: payment.id, status: 'REFUND_PROCESSING' }, data: { status: 'REFUNDED', providerPayload: { refundReason: reason, refundedOfflineBy: actorUserId || null, refundedOfflineAt: new Date().toISOString() } } });
        await prisma.paymentTransaction.create({ data: { paymentId: payment.id, provider: 'CASH', type: 'REFUND', status: updated.count ? 'CONFIRMED_OFFLINE_REFUND' : 'SKIPPED' } });
        return prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    }
    const url = payment.method === 'TELEBIRR' ? cfg('TELEBIRR_REFUND_URL') : cfg('CBE_BIRR_REFUND_URL');
    if (!url) {
        await prisma.payment.updateMany({ where: { id: payment.id, status: 'REFUND_PROCESSING' }, data: { status: 'PAID' } });
        throw new AppError(503, 'REFUND_NOT_CONFIGURED', 'Online refund gateway URL is not configured; payment remains PAID');
    }
    try {
        const response = await postProvider(url, { paymentId: payment.id, providerRef: payment.providerRef, outTradeNo: payment.id, amount: Number(payment.amount).toFixed(2), currency: payment.currency, reason });
        const state = String(response.status ?? response.refundStatus ?? response.refund_status ?? 'SUCCESS').toUpperCase();
        if (!['SUCCESS', 'REFUNDED', 'ACCEPTED', 'OK'].includes(state))
            throw new AppError(502, 'REFUND_PROVIDER_REJECTED', 'Refund provider did not confirm refund acceptance');
        await prisma.payment.updateMany({ where: { id: payment.id, status: 'REFUND_PROCESSING' }, data: { status: 'REFUNDED', failureReason: null } });
        await prisma.paymentTransaction.create({ data: { paymentId: payment.id, provider: payment.method, type: 'REFUND', status: 'VERIFIED_REFUND', payload: sanitizePayload(response) } });
        return prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    }
    catch (e) {
        // Recover to PAID so a failed/unreachable refund attempt can be retried later (never leave ambiguous REFUNDED state).
        await prisma.payment.updateMany({ where: { id: payment.id, status: 'REFUND_PROCESSING' }, data: { status: 'PAID', failureReason: `Refund attempt failed: ${e.message}`.slice(0, 280) } });
        await prisma.paymentTransaction.create({ data: { paymentId: payment.id, provider: payment.method, type: 'REFUND', status: 'REFUND_FAILED_RETRYABLE' } });
        throw e;
    }
}
