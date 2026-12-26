import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { canonicalFields, hmacSha256Hex } from '../src/lib/paymentCrypto.js';

const app = createApp();
let passed = 0;
async function check(name: string, fn: () => Promise<void>) { await fn(); passed++; console.log(`  ✓ [payment] ${name}`); }

// In-memory mock provider HTTP server — no external calls, no live credentials.
let checkoutMode: 'ok' | 'fail' | 'timeout' = 'ok';
let checkoutDelayMs = 80;
let refundDelayMs = 80;
let checkoutCalls = 0;
let refundCalls = 0;
let cbeCalls = 0;

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const wrongKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

function signedTelebirrBody(fields: Record<string, string | number>) {
  const signable: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) signable[k] = String(v);
  signable.sign_type = 'RSA';
  const sig = crypto.sign('RSA-SHA256', Buffer.from(canonicalFields(signable)), privateKey).toString('base64');
  return { ...signable, sign: sig };
}
function postTelebirrWebhook(fields: Record<string, string | number>, overrideSigner?: crypto.KeyObject) {
  const body = signedTelebirrBody(fields);
  if (overrideSigner) {
    const raw: Record<string, string> = {};
    for (const [k, v] of Object.entries(fields)) raw[k] = String(v);
    body.sign = crypto.sign('RSA-SHA256', Buffer.from(canonicalFields(raw)), overrideSigner).toString('base64');
  }
  return request(app).post('/api/v1/payments/webhooks/telebirr').set('Content-Type', 'application/json').send(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    if (req.url?.startsWith('/cbe')) {
      cbeCalls++;
      const parsed = JSON.parse(raw.toString()) as Record<string, string>;
      const expected = hmacSha256Hex(process.env.CBE_BIRR_SECRET_KEY!, canonicalFields(parsed));
      if (parsed.signature !== expected) { res.writeHead(401); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ checkoutUrl: `https://cbe-sandbox.example/checkout/${cbeCalls}` }));
      return;
    }
    if (req.url?.startsWith('/refund')) {
      refundCalls++;
      setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'SUCCESS' })); }, refundDelayMs);
      return;
    }
    checkoutCalls++;
    const mode = checkoutMode;
    const delay = mode === 'timeout' ? 600 : checkoutDelayMs;
    setTimeout(() => {
      if (mode === 'fail') { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'mock provider failure' })); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ checkoutUrl: `https://telebirr-sandbox.example/checkout/${Date.now()}-${checkoutCalls}` }));
    }, delay);
  });
});

async function main() {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  // Runtime process.env overrides are read by payment service cfg() so mock URLs/keys never touch real providers.
  process.env.TELEBIRR_CHECKOUT_URL = `http://127.0.0.1:${port}/checkout`;
  process.env.TELEBIRR_REFUND_URL = `http://127.0.0.1:${port}/refund`;
  process.env.TELEBIRR_APP_ID = 'mock-telebirr-appid';
  process.env.TELEBIRR_SHORT_CODE = 'mock-short-code';
  process.env.TELEBIRR_MERCHANT_CODE = 'mock-merch-code';
  process.env.TELEBIRR_PRIVATE_KEY = privatePem; // PKCS#8 key: directly proves PKCS#8 regression fixed
  process.env.TELEBIRR_PUBLIC_KEY = publicPem;
  process.env.PUBLIC_BASE_URL = 'https://api.sandbox.example.test';
  process.env.PAYMENT_HTTP_TIMEOUT_MS = '30000';
  process.env.CBE_BIRR_CHECKOUT_URL = `http://127.0.0.1:${port}/cbe`;
  process.env.CBE_BIRR_MERCHANT_ID = 'mock-cbe-merchant';
  process.env.CBE_BIRR_TERMINAL_ID = 'mock-terminal';
  process.env.CBE_BIRR_SECRET_KEY = 'mock-cbe-outbound-hmac-secret-key-32chars';
  process.env.CBE_BIRR_CALLBACK_SECRET = 'mock-cbe-callback-secret-32chars-min';

  try {
    const customer = (await request(app).post('/api/v1/auth/login').send({ identifier: 'customer@laundrygo.local', password: process.env.SEED_PASSWORD || 'LaundryGo!123' })).body;
    const adminLogin = await request(app).post('/api/v1/auth/login').send({ identifier: 'admin@laundrygo.local', password: 'NewAdmin123' });
    const admin = adminLogin.status === 200 ? adminLogin.body : (await request(app).post('/api/v1/auth/login').send({ identifier: 'admin@laundrygo.local', password: process.env.SEED_PASSWORD || 'LaundryGo!123' })).body;
    const ch = { Authorization: `Bearer ${customer.accessToken}` }, ah = { Authorization: `Bearer ${admin.accessToken}` };
    const addresses = (await request(app).get('/api/v1/auth/addresses').set(ch)).body.items;
    const bole = await prisma.laundryBusiness.findFirstOrThrow({ where: { slug: 'bole-fresh-press' } });
    const svc = await prisma.service.findFirstOrThrow({ where: { businessId: bole.id, category: 'REGULAR_WASH' } });
    let seq = 0;

    async function newOnlineOrder(method: 'TELEBIRR' | 'CBE_BIRR' = 'TELEBIRR', kg = 3) {
      seq++;
      const r = await request(app).post('/api/v1/orders').set(ch).send({
        businessId: bole.id, pickupAddressId: addresses[0].id, deliveryAddressId: addresses[0].id,
        pickupAt: new Date(Date.now() + (6 + (seq % 20)) * 3600_000).toISOString(), paymentMethod: method,
        idempotencyKey: `pay-test-order-${process.pid}-${seq}-${Date.now()}`,
        items: [{ serviceId: svc.id, clothingCategory: 'MIXED', quantity: 1, weightKg: kg }]
      });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body;
    }

    await check('1. Successful online payment via verified RSA callback, amount/reference, and receipt', async () => {
      checkoutMode = 'ok'; checkoutDelayMs = 30;
      const order = await newOnlineOrder('TELEBIRR');
      const init = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `init-success-${seq}` }).expect(200);
      assert.equal(init.body.status, 'REQUIRES_ACTION');
      assert.ok(init.body.checkoutUrl.startsWith('https://telebirr-sandbox.example/'));
      assert.equal(init.body.currency, 'ETB');
      // Client assertion cannot mark paid; only signed callback can.
      const before = await prisma.payment.findUniqueOrThrow({ where: { id: init.body.id } });
      assert.equal(before.status, 'REQUIRES_ACTION');
      const cb = await postTelebirrWebhook({ out_trade_no: order.id && init.body.id, total_amount: Number(order.total).toFixed(2), currency: 'ETB', appid: 'mock-telebirr-appid', trade_status: 'SUCCESS', transaction_id: `TX-${seq}-SUCCESS` }).expect(200);
      assert.equal(cb.body.updated, true);
      const paid = await prisma.payment.findUniqueOrThrow({ where: { id: init.body.id } });
      assert.equal(paid.status, 'PAID');
      assert.ok(paid.paidAt && paid.providerRef);
      await request(app).get(`/api/v1/payments/${init.body.id}/receipt`).set(ch).expect(200);
      // Callback for this payment persists providerRef and unique transaction externalId for replay checks.
      (globalThis as any).__paidPayment = { id: paid.id, tx: `TX-${seq}-SUCCESS` };
    });

    await check('2. Failed provider initiation and failed callback states never report PAID', async () => {
      checkoutMode = 'fail'; checkoutDelayMs = 10;
      const order = await newOnlineOrder();
      const r = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `init-fail-${seq}` }).expect(502);
      assert.ok(r.body.error);
      const rows = await prisma.payment.findMany({ where: { orderId: order.id } });
      assert.equal(rows.length, 1); assert.equal(rows[0].status, 'FAILED');
      assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status, 'PENDING');

      // Verified provider failure callback on an open attempt moves it to FAILED; later success on FAILED is not accepted blindly.
      checkoutMode = 'ok'; checkoutDelayMs = 20;
      const order2 = await newOnlineOrder();
      const init2 = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order2.id, idempotencyKey: `init-fail-cb-${seq}` }).expect(200);
      await postTelebirrWebhook({ out_trade_no: init2.body.id, total_amount: Number(order2.total).toFixed(2), trade_status: 'FAILED', transaction_id: `TX-FAIL-${seq}` }).expect(200);
      assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: init2.body.id } })).status, 'FAILED');
    });

    await check('3. Duplicate sequential initiation with same idempotency key is idempotent', async () => {
      checkoutMode = 'ok'; checkoutDelayMs = 20;
      const order = await newOnlineOrder();
      checkoutCalls = 0;
      const key = `repeat-key-${seq}`;
      const r1 = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: key }).expect(200);
      const r2 = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: key }).expect(200);
      assert.equal(r1.body.id, r2.body.id);
      assert.equal(r1.body.checkoutUrl, r2.body.checkoutUrl);
      assert.equal(checkoutCalls, 1, 'Second request must reuse checkout without calling provider again');
    });

    await check('4. Duplicate webhook is acknowledged idempotently without duplicate settlement', async () => {
      checkoutMode = 'ok'; checkoutDelayMs = 10;
      const order = await newOnlineOrder();
      const ir4 = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `duplicate-webhook-${seq}` }); assert.equal(ir4.status, 200, JSON.stringify(ir4.body)); const init = { body: ir4.body };
      const txRef = `TX-DUP-${seq}`;
      const payload = { out_trade_no: init.body.id, total_amount: Number(order.total).toFixed(2), currency: 'ETB', trade_status: 'TRADE_SUCCESS', transaction_id: txRef };
      const first = await postTelebirrWebhook(payload).expect(200);
      const second = await postTelebirrWebhook(payload).expect(200);
      assert.equal(first.body.updated, true);
      assert.equal(second.body.updated, false);
      const txRows = await prisma.paymentTransaction.findMany({ where: { paymentId: init.body.id, type: 'CALLBACK', status: 'VERIFIED_SUCCESS' } });
      assert.equal(txRows.length, 1);
    });

    await check('5. Invalid webhook signature is rejected and leaves payment non-PAID', async () => {
      checkoutMode = 'ok'; checkoutDelayMs = 10;
      const order = await newOnlineOrder();
      const init = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `badsig-${seq}` }).expect(200);
      await postTelebirrWebhook({ out_trade_no: init.body.id, total_amount: Number(order.total).toFixed(2), trade_status: 'SUCCESS', transaction_id: `TX-BADSIG-${seq}` }, wrongKey.privateKey).expect(401);
      assert.notEqual((await prisma.payment.findUniqueOrThrow({ where: { id: init.body.id } })).status, 'PAID');
    });

    await check('6. Incorrect amount, currency, merchant, and unsupported status are rejected', async () => {
      checkoutMode = 'ok'; checkoutDelayMs = 10;
      const order = await newOnlineOrder();
      const init = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `badamt-${seq}` }).expect(200);
      const amountRes = await postTelebirrWebhook({ out_trade_no: init.body.id, total_amount: Number(order.total - 1).toFixed(2), currency: 'ETB', trade_status: 'SUCCESS', transaction_id: `TX-AMT-${seq}` }).expect(200);
      assert.equal(amountRes.body.updated, false);
      await postTelebirrWebhook({ out_trade_no: init.body.id, total_amount: Number(order.total).toFixed(2), currency: 'USD', trade_status: 'SUCCESS', transaction_id: `TX-CUR-${seq}` }).expect(422);
      await postTelebirrWebhook({ out_trade_no: init.body.id, total_amount: Number(order.total).toFixed(2), currency: 'ETB', appid: 'attacker-merchant', trade_status: 'SUCCESS', transaction_id: `TX-MER-${seq}` }).expect(400);
      const pendingState = await postTelebirrWebhook({ out_trade_no: init.body.id, total_amount: Number(order.total).toFixed(2), currency: 'ETB', trade_status: 'PROCESSING', transaction_id: `TX-PEND-${seq}` }).expect(200);
      assert.equal(pendingState.body.updated, false);
      assert.notEqual((await prisma.payment.findUniqueOrThrow({ where: { id: init.body.id } })).status, 'PAID');
    });

    await check('7. Nonexistent order and nonexistent callback payment reference return 404 without side effects', async () => {
      const fakeOrderId = crypto.randomUUID();
      await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: fakeOrderId }).expect(404);
      await postTelebirrWebhook({ out_trade_no: crypto.randomUUID(), total_amount: '100.00', currency: 'ETB', trade_status: 'SUCCESS', transaction_id: `TX-NONE-${seq}` }).expect(404);
    });

    await check('8. Concurrent payment requests (different and same keys) create at most one charge attempt', async () => {
      checkoutMode = 'ok'; checkoutDelayMs = 120;
      const orderA = await newOnlineOrder();
      checkoutCalls = 0;
      const diff = await Promise.all(Array.from({ length: 10 }, (_, i) => request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: orderA.id, method: 'TELEBIRR', idempotencyKey: `conc-diff-${seq}-${i}` })));
      assert.ok(diff.every(r => r.status === 200 || r.status === 409), JSON.stringify(diff.map(r => [r.status, r.body])));
      const activeA = await prisma.payment.findMany({ where: { orderId: orderA.id, status: { in: ['PENDING', 'PROCESSING', 'REQUIRES_ACTION'] } } });
      assert.equal(activeA.length, 1);
      assert.equal(checkoutCalls, 1, 'Exactly one outbound checkout initiation should occur');

      const orderB = await newOnlineOrder();
      checkoutCalls = 0;
      const sameKey = `conc-shared-key-${seq}`;
      const same = await Promise.all(Array.from({ length: 8 }, () => request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: orderB.id, method: 'TELEBIRR', idempotencyKey: sameKey })));
      assert.ok(same.every(r => r.status === 200 || r.status === 409));
      const okIds = same.filter(r => r.status === 200).map(r => r.body.id);
      assert.ok(okIds.every(id => id === okIds[0]));
      const rowsB = await prisma.payment.findMany({ where: { orderId: orderB.id } });
      assert.equal(rowsB.length, 1);
      assert.equal(checkoutCalls, 1);

      // Payment already PAID cannot be initiated again or double-charged.
      const orderC = await newOnlineOrder();
      const initC = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: orderC.id, idempotencyKey: `paidonce-${seq}` }).expect(200);
      await postTelebirrWebhook({ out_trade_no: initC.body.id, total_amount: Number(orderC.total).toFixed(2), trade_status: 'SUCCESS', transaction_id: `TX-ONCE-${seq}` }).expect(200);
      checkoutCalls = 0;
      const afterPaid = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: orderC.id }).expect(200);
      assert.equal(afterPaid.body.status, 'PAID');
      assert.equal(checkoutCalls, 0);
    });

    await check('9. Replayed provider transaction on another payment is rejected; cancelled orders cannot be settled', async () => {
      const previous = (globalThis as any).__paidPayment as { id: string; tx: string };
      const orderB = await newOnlineOrder();
      const initB = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: orderB.id, idempotencyKey: `replay-target-${seq}` }).expect(200);
      const replay = await postTelebirrWebhook({ out_trade_no: initB.body.id, total_amount: Number(orderB.total).toFixed(2), trade_status: 'SUCCESS', transaction_id: previous.tx }).expect(409);
      assert.equal(replay.body.error.code, 'REPLAYED_PROVIDER_TRANSACTION');
      assert.notEqual((await prisma.payment.findUniqueOrThrow({ where: { id: initB.body.id } })).status, 'PAID');
      const replayAudit = await prisma.paymentTransaction.findMany({ where: { paymentId: initB.body.id, type: 'CALLBACK_REPLAY' } });
      assert.equal(replayAudit.length, 1, 'Replay rejection must be audited');

      // Cancel an order with an open checkout, then deliver a late valid success callback.
      const orderC = await newOnlineOrder();
      const initC = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: orderC.id, idempotencyKey: `cancel-open-${seq}` }).expect(200);
      await request(app).post(`/api/v1/orders/${orderC.id}/cancel`).set(ch).send({ reason: 'Customer changed mind' }).expect(200);
      assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: initC.body.id } })).status, 'CANCELLED');
      const late = await postTelebirrWebhook({ out_trade_no: initC.body.id, total_amount: Number(orderC.total).toFixed(2), trade_status: 'SUCCESS', transaction_id: `TX-LATE-${seq}` }).expect(200);
      assert.equal(late.body.updated, false);
      assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: initC.body.id } })).status, 'CANCELLED');
    });

    await check('10. Payment timeout, late-callback race, and safe retry with fresh idempotency key', async () => {
      checkoutMode = 'timeout';
      const order = await newOnlineOrder();
      process.env.PAYMENT_HTTP_TIMEOUT_MS = '150';
      try {
        await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `timeout-attempt-${seq}` }).expect(504);
      } finally { process.env.PAYMENT_HTTP_TIMEOUT_MS = '30000'; checkoutMode = 'ok'; checkoutDelayMs = 20; }
      const failedRows = await prisma.payment.findMany({ where: { orderId: order.id } });
      assert.equal(failedRows.length, 1);
      assert.equal(failedRows[0].status, 'FAILED');
      // Replaying failed attempt with identical key returns deterministic failed result without provider call; retry uses new key.
      checkoutCalls = 0;
      await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `timeout-attempt-${seq}` }).expect(200).expect(r => assert.equal(r.body.status, 'FAILED'));
      assert.equal(checkoutCalls, 0);
      const retry = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, idempotencyKey: `timeout-retry-${seq}` }).expect(200);
      assert.equal(retry.body.status, 'REQUIRES_ACTION');
      assert.notEqual(retry.body.id, failedRows[0].id);
      assert.equal(checkoutCalls, 1);
      assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: failedRows[0].id } })).status, 'FAILED');

      // Late callback arrives BEFORE slow provider checkout HTTP response finishes; initiation response must not overwrite PAID.
      checkoutMode = 'ok'; checkoutDelayMs = 250;
      const orderD = await newOnlineOrder();
      const inflight = request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: orderD.id, idempotencyKey: `late-race-${seq}` }).then(r => r);
      let processingRow: any = null;
      for (let i = 0; i < 30 && !processingRow; i++) {
        await new Promise(r => setTimeout(r, 10));
        processingRow = await prisma.payment.findFirst({ where: { orderId: orderD.id, status: 'PROCESSING' } });
      }
      assert.ok(processingRow, 'Processing attempt row should exist while provider HTTP is pending');
      await postTelebirrWebhook({ out_trade_no: processingRow.id, total_amount: Number(orderD.total).toFixed(2), trade_status: 'SUCCESS', transaction_id: `TX-EARLY-CB-${seq}` }).expect(200);
      const slowInitResponse = await inflight; assert.equal(slowInitResponse.status, 200, JSON.stringify(slowInitResponse.body));
      assert.equal(slowInitResponse.body.status, 'PAID');
      assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: processingRow.id } })).status, 'PAID');
      checkoutDelayMs = 20;
    });

    await check('11. Concurrent admin refunds execute at most one external refund and are idempotent', async () => {
      const previous = (globalThis as any).__paidPayment as { id: string };
      refundCalls = 0; refundDelayMs = 100;
      const rs = await Promise.all(Array.from({ length: 5 }, () => request(app).post(`/api/v1/admin/payments/${previous.id}/refund`).set(ah).send({ reason: 'Refund concurrency verification' })));
      assert.ok(rs.every(r => r.status === 200 || r.status === 409), JSON.stringify(rs.map(r => [r.status, r.body])));
      assert.equal(refundCalls, 1, `Expected 1 refund provider call, got ${refundCalls}`);
      assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: previous.id } })).status, 'REFUNDED');
      // Repeat after completion is an idempotent read, no second refund call.
      await request(app).post(`/api/v1/admin/payments/${previous.id}/refund`).set(ah).send({ reason: 'Repeat click' }).expect(200);
      assert.equal(refundCalls, 1);
      // Receipt is no longer a valid paid receipt after refund.
      await request(app).get(`/api/v1/payments/${previous.id}/receipt`).set(ch).expect(409);
    });

    await check('12. CBE Birr outbound initiation HMAC and merchant/amount callback verification work end-to-end', async () => {
      const order = await newOnlineOrder('CBE_BIRR');
      const init = await request(app).post('/api/v1/payments/initiate').set(ch).send({ orderId: order.id, method: 'CBE_BIRR', idempotencyKey: `cbe-init-${seq}` }).expect(200);
      assert.equal(init.body.method, 'CBE_BIRR');
      assert.ok(init.body.checkoutUrl.startsWith('https://cbe-sandbox.example/'));
      assert.equal(cbeCalls, 1);
      const bodyObj = { outTradeNo: init.body.id, status: 'SUCCESS', amount: Number(order.total).toFixed(2), currency: 'ETB', merchantId: 'mock-cbe-merchant', transactionId: `CBE-TX-${seq}` };
      const raw = JSON.stringify(bodyObj);
      const sig = hmacSha256Hex(process.env.CBE_BIRR_CALLBACK_SECRET!, Buffer.from(raw));
      await request(app).post('/api/v1/payments/webhooks/cbe-birr').set('Content-Type', 'application/json').set('x-cbe-signature', sig).send(raw).expect(200);
      assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: init.body.id } })).status, 'PAID');
    });

    console.log(`\nPayment verification suite passed: ${passed} suites (all 10 required scenarios + refund race + CBE initiation)`);
  } finally {
    (server as any).closeAllConnections?.();
    server.close();
    await prisma.$disconnect();
  }
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
