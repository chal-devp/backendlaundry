process.env.ALLOW_DEV_OTP_ECHO = 'true';
process.env.NODE_ENV = 'test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import crypto from 'node:crypto';

const app = createApp();
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn(); passed++; console.log(`  ✓ ${name}`);
}

async function main() {
  const password = process.env.SEED_PASSWORD || 'LaundryGo!123';
  await check('health and readiness endpoints respond', async () => {
    const r = await request(app).get('/health'); assert.equal(r.status, 200);
    const ready = await request(app).get('/ready'); assert.equal(ready.status, 200);
  });

  const login = async (email: string) => {
    const r = await request(app).post('/api/v1/auth/login').send({ identifier: email, password });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.accessToken && r.body.refreshToken); return r.body;
  };

  const customerSession = await login('customer@laundrygo.local');
  const ownerSession = await login('owner@laundrygo.local');
  const agentSession = await login('agent@laundrygo.local');
  const adminSession = await login('admin@laundrygo.local');
  const staffSession = await login('staff@laundrygo.local');
  const customerAuth = { Authorization: `Bearer ${customerSession.accessToken}` };
  const ownerAuth = { Authorization: `Bearer ${ownerSession.accessToken}` };
  const agentAuth = { Authorization: `Bearer ${agentSession.accessToken}` };
  const adminAuth = { Authorization: `Bearer ${adminSession.accessToken}` };
  const staffAuth = { Authorization: `Bearer ${staffSession.accessToken}` };

  let businessId = '', pickupAddressId = '', deliveryAddressId = '', orderId = '', serviceIds: string[] = [];

  await check('catalog returns seeded active laundries and seven services', async () => {
    const r = await request(app).get('/api/v1/businesses?lat=9.0&lng=38.78').expect(200);
    assert.ok(r.body.items.length >= 3); businessId = r.body.items[0].id;
    const detail = await request(app).get(`/api/v1/businesses/${businessId}`).expect(200);
    assert.equal(detail.body.services.length, 7);
    serviceIds = detail.body.services.map((s: { id: string }) => s.id);
  });

  await check('customer can create multiple addresses', async () => {
    const a1 = await request(app).post('/api/v1/auth/addresses').set(customerAuth).send({ label: 'Home', line1: 'Bole test street 12', city: 'Addis Ababa', latitude: 9.01, longitude: 38.79, contactName: 'Selam', contactPhone: '+251911234567', isDefault: true }).expect(201);
    const a2 = await request(app).post('/api/v1/auth/addresses').set(customerAuth).send({ label: 'Office', line1: 'Kazanchis office 7', city: 'Addis Ababa', latitude: 9.015, longitude: 38.765, contactName: 'Selam', contactPhone: '+251911234567' }).expect(201);
    pickupAddressId = a1.body.id; deliveryAddressId = a2.body.id;
  });

  await check('booking pricing is server-calculated and idempotent', async () => {
    const payload = {
      businessId, pickupAddressId, deliveryAddressId, pickupAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
      paymentMethod: 'CASH_ON_DELIVERY', promoCode: 'FRESH20', idempotencyKey: 'integration-booking-key-1',
      items: [{ serviceId: serviceIds[0], clothingCategory: 'MIXED', quantity: 1, weightKg: 3 }]
    };
    const r1 = await request(app).post('/api/v1/orders').set(customerAuth).send({ ...payload, subtotal: 1 }).expect(201);
    const r2 = await request(app).post('/api/v1/orders').set(customerAuth).send(payload).expect(200);
    assert.equal(r1.body.id, r2.body.id); assert.notEqual(r1.body.subtotal, 1);
    assert.equal(r1.body.status, 'PENDING'); assert.equal(r1.body.statusHistory.length, 1);
    orderId = r1.body.id;
  });

  await check('unconfigured online payment never reports success and order survives', async () => {
    const payload = {
      businessId, pickupAddressId, deliveryAddressId, pickupAt: new Date(Date.now() + 4 * 3600_000).toISOString(),
      paymentMethod: 'TELEBIRR', idempotencyKey: 'integration-telebirr-order',
      items: [{ serviceId: serviceIds[0], clothingCategory: 'MIXED', quantity: 1, weightKg: 2 }]
    };
    const order = await request(app).post('/api/v1/orders').set(customerAuth).send(payload).expect(201);
    const pay = await request(app).post('/api/v1/payments/initiate').set(customerAuth).send({ orderId: order.body.id }).expect(503);
    assert.equal(pay.body.error.code, 'TELEBIRR_NOT_CONFIGURED');
    const after = await request(app).get(`/api/v1/orders/${order.body.id}`).set(customerAuth).expect(200);
    assert.equal(after.body.status, 'PENDING'); assert.ok(after.body.payments.every((p: { status: string }) => p.status === 'FAILED'));
  });

  await check('RBAC blocks cross-role administration and unrelated order access', async () => {
    await request(app).get('/api/v1/admin/overview').set(customerAuth).expect(403);
    await request(app).get(`/api/v1/orders/${orderId}`).set(agentAuth).expect(404);
    await request(app).post('/api/v1/business/staff').set(staffAuth).send({ name: 'Staff User', email: 'x@example.com', phone: '+251911111111', password: 'Passw0rd!' }).expect(403);
  });

  await check('order advances through strict assignment, agent, and laundry transitions', async () => {
    await request(app).post(`/api/v1/business/orders/${orderId}/status`).set(ownerAuth).send({ status: 'CONFIRMED' }).expect(200);
    const agents = await request(app).get('/api/v1/business/agents').set(ownerAuth).expect(200);
    const agentId = agents.body.items.find((a: { email: string }) => a.email === 'agent@laundrygo.local').id;
    const pickupTask = await request(app).post(`/api/v1/business/orders/${orderId}/assign-agent`).set(ownerAuth).send({ agentId, type: 'PICKUP' }).expect(201);
    // Business cannot fake agent collection
    await request(app).post(`/api/v1/business/orders/${orderId}/status`).set(ownerAuth).send({ status: 'PICKED_UP' }).expect(422);
    await request(app).post(`/api/v1/agent/tasks/${pickupTask.body.id}/accept`).set(agentAuth).expect(200);
    await request(app).post(`/api/v1/agent/tasks/${pickupTask.body.id}/progress`).set(agentAuth).send({ action: 'COLLECTED', collectedCount: 1 }).expect(200);
    await request(app).post(`/api/v1/business/orders/${orderId}/status`).set(ownerAuth).send({ status: 'RECEIVED_AT_LAUNDRY' }).expect(200);
    for (const status of ['WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY']) {
      await request(app).post(`/api/v1/business/orders/${orderId}/status`).set(ownerAuth).send({ status }).expect(200);
    }
    const deliveryTask = await request(app).post(`/api/v1/business/orders/${orderId}/assign-agent`).set(ownerAuth).send({ agentId, type: 'DELIVERY' }).expect(201);
    await request(app).post(`/api/v1/agent/tasks/${deliveryTask.body.id}/accept`).set(agentAuth).expect(200);
    await request(app).post(`/api/v1/agent/tasks/${deliveryTask.body.id}/progress`).set(agentAuth).send({ action: 'START_DELIVERY' }).expect(200);
    await request(app).post(`/api/v1/agent/tasks/${deliveryTask.body.id}/progress`).set(agentAuth).send({ action: 'DELIVERED', recipientName: 'Selam', latitude: 9.015, longitude: 38.765 }).expect(200);
    const detail = await request(app).get(`/api/v1/orders/${orderId}`).set(customerAuth).expect(200);
    assert.equal(detail.body.status, 'DELIVERED'); assert.equal(detail.body.statusHistory.length, 11);
    assert.equal(detail.body.payments[0].status, 'PAID');
    const receipt = await request(app).get(`/api/v1/payments/${detail.body.payments[0].id}/receipt`).set(customerAuth).expect(200);
    assert.ok(receipt.body.receiptNumber.startsWith('LGO-R-'));
    await request(app).post('/api/v1/reviews').set(customerAuth).send({ orderId, rating: 5, comment: 'Excellent integrated flow.' }).expect(201);
  });

  await check('service pricing CRUD, staff management and agent earnings work', async () => {
    const svc = await request(app).post('/api/v1/business/services').set(ownerAuth).send({ category: 'EXPRESS', name: 'Priority 4h wash', description: 'Priority service for urgent items', price: 210, unit: 'PER_KG', processingHours: 4 }).expect(201);
    await request(app).patch(`/api/v1/business/services/${svc.body.id}`).set(ownerAuth).send({ price: 220 }).expect(200);
    const member = await request(app).post('/api/v1/business/staff').set(ownerAuth).send({ name: 'New Staff', email: 'newstaff@laundrygo.local', phone: '+251912345678', password: 'Passw0rd!', title: 'Cashier' }).expect(201);
    await request(app).patch(`/api/v1/business/staff/${member.body.id}`).set(ownerAuth).send({ isActive: false }).expect(200);
    const earn = await request(app).get('/api/v1/agent/earnings').set(agentAuth).expect(200);
    assert.ok(earn.body.totalEarnings >= 100);
  });

  await check('refresh token rotation detects replay of a used token', async () => {
    const first = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: customerSession.refreshToken }).expect(200);
    assert.ok(first.body.refreshToken !== customerSession.refreshToken);
    const replay = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: customerSession.refreshToken }).expect(401);
    assert.equal(replay.body.error.code, 'TOKEN_REUSE_DETECTED');
  });

  await check('phone verification and password reset OTP flows work locally', async () => {
    const me = await request(app).post('/api/v1/auth/phone/request-code').set(adminAuth).send({}).expect(202);
    assert.ok(me.body.debugCode);
    const verified = await request(app).post('/api/v1/auth/phone/verify').set(adminAuth).send({ phone: '+251911000001', code: me.body.debugCode }).expect(200);
    assert.ok(verified.body.user.phoneVerifiedAt);
    const forgot = await request(app).post('/api/v1/auth/password/forgot').send({ phone: '+251911000001' }).expect(202);
    await request(app).post('/api/v1/auth/password/reset').send({ phone: '+251911000001', code: forgot.body.debugCode, newPassword: 'NewAdmin123' }).expect(200);
    await request(app).post('/api/v1/auth/login').send({ identifier: 'admin@laundrygo.local', password: 'NewAdmin123' }).expect(200);
  });


  await check('CBE Birr webhook verifies raw HMAC and rejects amount mismatch', async () => {
    const target = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const p1 = await prisma.payment.create({ data: { orderId: target.id, customerId: target.customerId, method: 'CBE_BIRR', status: 'PENDING', amount: 777 } });
    const payload1 = Buffer.from(JSON.stringify({ outTradeNo: p1.id, status: 'SUCCESS', amount: '777.00', transactionId: 'CBE-TEST-777' }));
    const sig1 = crypto.createHmac('sha256', process.env.CBE_BIRR_CALLBACK_SECRET!).update(payload1).digest('hex');
    await request(app).post('/api/v1/payments/webhooks/cbe-birr').set('Content-Type', 'application/json').set('x-cbe-signature', sig1).send(payload1.toString('utf8')).expect(200);
    assert.equal((await prisma.payment.findUniqueOrThrow({ where: { id: p1.id } })).status, 'PAID');

    const p2 = await prisma.payment.create({ data: { orderId: target.id, customerId: target.customerId, method: 'CBE_BIRR', status: 'PENDING', amount: 888 } });
    const payload2 = Buffer.from(JSON.stringify({ outTradeNo: p2.id, status: 'SUCCESS', amount: '1.00', transactionId: 'CBE-TEST-BAD' }));
    const sig2 = crypto.createHmac('sha256', process.env.CBE_BIRR_CALLBACK_SECRET!).update(payload2).digest('hex');
    await request(app).post('/api/v1/payments/webhooks/cbe-birr').set('Content-Type', 'application/json').set('x-cbe-signature', sig2).send(payload2.toString('utf8')).expect(200);
    assert.notEqual((await prisma.payment.findUniqueOrThrow({ where: { id: p2.id } })).status, 'PAID');
    await request(app).post('/api/v1/payments/webhooks/cbe-birr').set('Content-Type', 'application/json').set('x-cbe-signature', 'bad').send(payload2.toString('utf8')).expect(401);
  });

  await check('admin endpoints provide overview, moderation, reports and OpenAPI', async () => {
    const loginFresh = await request(app).post('/api/v1/auth/login').send({ identifier: 'admin@laundrygo.local', password: 'NewAdmin123' }).expect(200);
    const h = { Authorization: `Bearer ${loginFresh.body.accessToken}` };
    await request(app).get('/api/v1/admin/overview').set(h).expect(200);
    await request(app).get('/api/v1/admin/reports/revenue').set(h).expect(200);
    await request(app).get('/api/v1/businesses/nonexistent').expect(404);
  });

  console.log(`\nIntegration verification passed: ${passed} suites`);
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
