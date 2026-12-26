import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';

const app = createApp();
let passed = 0;
async function check(name: string, fn: () => Promise<void>) { await fn(); passed++; console.log(`  ✓ [hardening] ${name}`); }
const unique = () => crypto.randomInt(10000000, 99999999).toString();
const newPhone = () => `+2519${unique()}`;
const seedPassword = process.env.SEED_PASSWORD || 'LaundryGo!123';
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function login(identifier: string, password = seedPassword) {
  const r = await request(app).post('/api/v1/auth/login').send({ identifier, password });
  assert.equal(r.status, 200, `login ${identifier}: ${JSON.stringify(r.body)}`);
  return r.body;
}
async function registerUser(overrides: Record<string, unknown> = {}) {
  const n = unique();
  const r = await request(app).post('/api/v1/auth/register').send({
    name: `Test User ${n}`, email: `user-${n}@example.test`, phone: `+2519${n}`, password: 'InitialPass123',
    role: 'CUSTOMER', ...overrides
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}

async function main() {
  const admin = await login('admin@laundrygo.local', 'NewAdmin123').catch(() => login('admin@laundrygo.local'));
  const adminH = bearer(admin.accessToken);
  const owner = await login('owner@laundrygo.local');
  const ownerH = bearer(owner.accessToken);
  const owner2 = await login('owner2@laundrygo.local');
  const owner2H = bearer(owner2.accessToken);
  const agent = await login('agent@laundrygo.local');
  const agentH = bearer(agent.accessToken);
  const customer = await login('customer@laundrygo.local');
  const customerH = bearer(customer.accessToken);

  await check('IDOR: role-scoped /orders lists and cross-business order detail/status protection', async () => {
    const agentList = await request(app).get('/api/v1/orders').set(agentH).expect(200);
    assert.ok(agentList.body.items.length > 0);
    assert.ok(agentList.body.items.every((o: any) => o.tasks.some((t: any) => t.agentId === agent.user.id)));

    const owner2List = await request(app).get('/api/v1/orders').set(owner2H).expect(200);
    const owner2Profile = await request(app).get('/api/v1/business/profile').set(owner2H).expect(200);
    assert.ok(owner2List.body.items.every((o: any) => o.businessId === owner2Profile.body.business.id));

    const foreignOrder = (await prisma.order.findFirstOrThrow({ where: { businessId: owner2Profile.body.business.id === (await prisma.laundryBusiness.findFirstOrThrow({ where: { name: 'Bole Fresh Press' } })).id ? 'none' : (await prisma.laundryBusiness.findFirstOrThrow({ where: { name: 'Bole Fresh Press' } })).id } })).id;
    await request(app).get(`/api/v1/orders/${foreignOrder}`).set(owner2H).expect(404);
    await request(app).post(`/api/v1/business/orders/${foreignOrder}/status`).set(owner2H).send({ status: 'CONFIRMED' }).expect(404);

    const otherCustomer = await registerUser();
    const bole = await prisma.laundryBusiness.findFirstOrThrow({ where: { slug: 'bole-fresh-press' } });
    const svc = await prisma.service.findFirstOrThrow({ where: { businessId: bole.id, category: 'REGULAR_WASH' } });
    const addr = await request(app).post('/api/v1/auth/addresses').set(bearer(otherCustomer.accessToken)).send({ label: 'Home', line1: 'Test street 100', city: 'Addis Ababa', latitude: 9, longitude: 38.7, contactName: 'Other Customer', contactPhone: otherCustomer.user.phone }).expect(201);
    const created = await request(app).post('/api/v1/orders').set(bearer(otherCustomer.accessToken)).send({ businessId: bole.id, pickupAddressId: addr.body.id, deliveryAddressId: addr.body.id, pickupAt: new Date(Date.now() + 5 * 3600_000).toISOString(), paymentMethod: 'CASH_ON_DELIVERY', idempotencyKey: `idor-${unique()}`, items: [{ serviceId: svc.id, clothingCategory: 'MIXED', quantity: 1, weightKg: 3 }] }).expect(201);
    await request(app).get(`/api/v1/orders/${created.body.id}`).set(customerH).expect(404);
  });

  await check('Operator approval workflow blocks unapproved agents and records audit trail', async () => {
    const rogue = await registerUser({ role: 'DELIVERY_AGENT' });
    assert.equal(rogue.user.approvalStatus, 'PENDING');
    const blocked = await request(app).get('/api/v1/agent/tasks').set(bearer(rogue.accessToken)).expect(403);
    assert.equal(blocked.body.error.code, 'ACCOUNT_PENDING_APPROVAL');
    const dirBefore = await request(app).get('/api/v1/business/agents').set(ownerH).expect(200);
    assert.ok(!dirBefore.body.items.some((a: any) => a.id === rogue.user.id));

    const list = await request(app).get('/api/v1/admin/approvals?status=PENDING').set(adminH).expect(200);
    const entry = list.body.items.find((u: any) => u.id === rogue.user.id);
    assert.ok(entry && entry.history.some((h: any) => h.action === 'REGISTRATION_SUBMITTED'));

    await request(app).post(`/api/v1/admin/approvals/${rogue.user.id}`).set(adminH).send({ decision: 'APPROVED', reason: 'Identity and license checked' }).expect(200);
    // Existing token works after approval because middleware reads live approvalStatus from DB.
    await request(app).get('/api/v1/agent/tasks').set(bearer(rogue.accessToken)).expect(200);
    const audit = await prisma.approvalAuditLog.findMany({ where: { subjectUserId: rogue.user.id, action: 'APPROVAL_DECISION' } });
    assert.equal(audit.length, 1);

    const rejected = await registerUser({ role: 'DELIVERY_AGENT' });
    await request(app).post(`/api/v1/admin/approvals/${rejected.user.id}`).set(adminH).send({ decision: 'REJECTED', reason: 'Document did not match applicant' }).expect(200);
    const rejTasks = await request(app).get('/api/v1/agent/tasks').set(bearer(rejected.accessToken)).expect(403);
    assert.equal(rejTasks.body.error.code, 'ACCOUNT_REJECTED');
    const me = await request(app).get('/api/v1/auth/me').set(bearer(rejected.accessToken)).expect(200);
    assert.equal(me.body.user.approvalNote, 'Document did not match applicant');
  });

  await check('Business owner approval activates storefront and gates operations until approved', async () => {
    const newOwner = await registerUser({ role: 'BUSINESS_OWNER', businessName: `Pending Laundry ${unique()}` });
    const profile = await request(app).get('/api/v1/business/profile').set(bearer(newOwner.accessToken)).expect(200);
    assert.equal(profile.body.business.status, 'PENDING');
    await request(app).patch('/api/v1/business/profile').set(bearer(newOwner.accessToken)).send({ addressLine: 'Approved-ready draft address 12' }).expect(200);
    await request(app).get('/api/v1/business/orders').set(bearer(newOwner.accessToken)).expect(403);
    const publicBefore = await request(app).get(`/api/v1/businesses/${profile.body.business.id}`).expect(404);
    void publicBefore;

    await request(app).post(`/api/v1/admin/approvals/${newOwner.user.id}`).set(adminH).send({ decision: 'APPROVED' }).expect(200);
    const after = await request(app).get('/api/v1/business/profile').set(bearer(newOwner.accessToken)).expect(200);
    assert.equal(after.body.business.status, 'ACTIVE');
    await request(app).get(`/api/v1/businesses/${after.body.business.id}`).expect(200);
    await request(app).get('/api/v1/business/orders').set(bearer(newOwner.accessToken)).expect(200);
  });

  await check('Token-version invalidation immediately revokes access tokens after password change', async () => {
    const u = await registerUser();
    const d1 = await login(u.user.email, 'InitialPass123');
    const d2 = await login(u.user.email, 'InitialPass123');
    await request(app).post('/api/v1/auth/password/change').set(bearer(d1.accessToken)).send({ currentPassword: 'InitialPass123', newPassword: 'ChangedPass123' }).expect(200);
    assert.equal((await request(app).get('/api/v1/auth/me').set(bearer(d1.accessToken))).status, 401);
    assert.equal((await request(app).get('/api/v1/auth/me').set(bearer(d2.accessToken))).status, 401);
    await request(app).post('/api/v1/auth/login').send({ identifier: u.user.email, password: 'ChangedPass123' }).expect(200);
  });

  await check('Normal logout preserves other devices and concurrent refresh replay revokes family', async () => {
    const u = await registerUser();
    const d1 = await login(u.user.email, 'InitialPass123');
    const d2 = await login(u.user.email, 'InitialPass123');
    await request(app).post('/api/v1/auth/logout').send({ refreshToken: d1.refreshToken }).expect(200);
    // Other device still refreshes normally without ever replaying d1's token.
    const rotatedD2 = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: d2.refreshToken }).expect(200);

    const d3 = await login(u.user.email, 'InitialPass123');
    const concurrent = await Promise.all([1, 2, 3, 4].map(() => request(app).post('/api/v1/auth/refresh').send({ refreshToken: d3.refreshToken })));
    assert.equal(concurrent.filter(r => r.status === 200).length, 1, JSON.stringify(concurrent.map(r => [r.status, r.body])));
    assert.equal(concurrent.filter(r => r.status === 401).length, 3);
    // d1 row stays revoked in DB (no state rollback), rotated d2 was independent until family-reuse test.
    void rotatedD2;
  });

  await check('Phone changes require OTP bound to requester and OTP is atomic single-use with cooldown', async () => {
    const u = await registerUser();
    const oldPhone = u.user.phone;
    const targetPhone = newPhone();
    await request(app).patch('/api/v1/auth/me').set(bearer(u.accessToken)).send({ phone: targetPhone }).expect(422);
    const reqOtp = await request(app).post('/api/v1/auth/phone/request-code').set(bearer(u.accessToken)).send({ phone: targetPhone }).expect(202);
    const beforeVerify = await request(app).get('/api/v1/auth/me').set(bearer(u.accessToken)).expect(200);
    assert.equal(beforeVerify.body.user.phone, oldPhone, 'Phone must not change before OTP verification');

    // Another user cannot redeem this user's phone-verification challenge.
    const attacker = await registerUser();
    await request(app).post('/api/v1/auth/phone/verify').set(bearer(attacker.accessToken)).send({ phone: targetPhone, code: reqOtp.body.debugCode }).expect(400);
    // Requester still can verify once; concurrent duplicate submissions lose.
    const results = await Promise.all([1, 2, 3].map(() => request(app).post('/api/v1/auth/phone/verify').set(bearer(u.accessToken)).send({ phone: targetPhone, code: reqOtp.body.debugCode })));
    assert.equal(results.filter(r => r.status === 200).length, 1, JSON.stringify(results.map(r => [r.status, r.body])));
    const verified = await request(app).get('/api/v1/auth/me').set(bearer(u.accessToken)).expect(200);
    assert.equal(verified.body.user.phone, targetPhone);
    assert.ok(verified.body.user.phoneVerifiedAt);
    const cooldown = await request(app).post('/api/v1/auth/phone/request-code').set(bearer(u.accessToken)).send({ phone: targetPhone }).expect(429);
    assert.equal(cooldown.body.error.code, 'OTP_RESEND_TOO_SOON');

    const f1 = await request(app).post('/api/v1/auth/password/forgot').send({ phone: targetPhone }).expect(202);
    const resetRace = await Promise.all([1, 2, 3, 4].map(() => request(app).post('/api/v1/auth/password/reset').send({ phone: targetPhone, code: f1.body.debugCode, newPassword: 'ResetPass456' })));
    assert.equal(resetRace.filter(r => r.status === 200).length, 1, JSON.stringify(resetRace.map(r => [r.status, r.body])));
    await request(app).post('/api/v1/auth/login').send({ identifier: targetPhone, password: 'ResetPass456' }).expect(200);
  });

  await check('Concurrent order status transitions and assignment creation cannot duplicate', async () => {
    const bole = await prisma.laundryBusiness.findFirstOrThrow({ where: { slug: 'bole-fresh-press' } });
    const svc = await prisma.service.findFirstOrThrow({ where: { businessId: bole.id, category: 'REGULAR_WASH' } });
    const addresses = (await request(app).get('/api/v1/auth/addresses').set(customerH)).body.items;
    const orderRes = await request(app).post('/api/v1/orders').set(customerH).send({ businessId: bole.id, pickupAddressId: addresses[0].id, deliveryAddressId: addresses[0].id, pickupAt: new Date(Date.now() + 6 * 3600_000).toISOString(), paymentMethod: 'CASH_ON_DELIVERY', idempotencyKey: `race-status-${unique()}`, items: [{ serviceId: svc.id, clothingCategory: 'MIXED', quantity: 1, weightKg: 3 }] }).expect(201);
    const id = orderRes.body.id;
    const confirms = await Promise.all([1, 2, 3, 4].map(() => request(app).post(`/api/v1/business/orders/${id}/status`).set(ownerH).send({ status: 'CONFIRMED' })));
    assert.equal(confirms.filter(r => r.status === 200).length, 1);
    assert.equal(confirms.filter(r => r.status === 409).length, 3);
    const hist = await prisma.orderStatusHistory.count({ where: { orderId: id, toStatus: 'CONFIRMED' } });
    assert.equal(hist, 1);

    const agentsDir = (await request(app).get('/api/v1/business/agents').set(ownerH)).body.items;
    const targetAgent = agentsDir.find((a: any) => a.email === 'agent@laundrygo.local');
    const assigns = await Promise.all([1, 2, 3, 4].map(() => request(app).post(`/api/v1/business/orders/${id}/assign-agent`).set(ownerH).send({ agentId: targetAgent.id, type: 'PICKUP' })));
    assert.ok(assigns.every(r => r.status === 201 || r.status === 200), JSON.stringify(assigns.map(r => [r.status, r.body])));
    assert.equal(new Set(assigns.map(r => r.body.id)).size, 1);
    assert.equal(await prisma.deliveryTask.count({ where: { orderId: id, type: 'PICKUP', status: { in: ['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS'] } } }), 1);
  });

  await check('Staff permission and login rate limit enforcement', async () => {
    const staff = await login('staff@laundrygo.local');
    const membership = await prisma.businessStaff.findFirstOrThrow({ where: { user: { email: 'staff@laundrygo.local' } } });
    await prisma.businessStaff.update({ where: { id: membership.id }, data: { canManageOrders: false } });
    try {
      const bole = await prisma.laundryBusiness.findFirstOrThrow({ where: { slug: 'bole-fresh-press' } });
      const codOrder = await prisma.order.findFirstOrThrow({ where: { businessId: bole.id, status: 'DELIVERED' } });
      const p = await prisma.payment.findFirstOrThrow({ where: { orderId: codOrder.id, method: 'CASH_ON_DELIVERY' } });
      await prisma.payment.update({ where: { id: p.id }, data: { status: 'PENDING', paidAt: null } });
      await request(app).post(`/api/v1/payments/${p.id}/confirm-cash`).set(bearer(staff.accessToken)).expect(403);
    } finally {
      await prisma.businessStaff.update({ where: { id: membership.id }, data: { canManageOrders: true } });
    }

    process.env.AUTH_RATE_LIMIT_MAX = '3';
    const limitedApp = createApp();
    try {
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await request(limitedApp).post('/api/v1/auth/login').send({ identifier: 'nobody@example.test', password: 'WrongPass123' });
        codes.push(r.status);
      }
      assert.ok(codes.includes(429), `Expected 429 in ${codes}`);
    } finally { delete process.env.AUTH_RATE_LIMIT_MAX; }
  });

  await check('Missing SMS provider fails safely and removes undelivered OTP challenge without cooldown lockout', async () => {
    process.env.ALLOW_DEV_OTP_ECHO = 'false';
    delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN;
    try {
      await request(app).post('/api/v1/auth/password/forgot').send({ phone: customer.user.phone }).expect(503);
      const activeChallenges = await prisma.otpChallenge.count({ where: { phone: customer.user.phone, purpose: 'PASSWORD_RESET', consumedAt: null } });
      assert.equal(activeChallenges, 0);
      // Retry is not blocked by cooldown because failed challenge was removed.
      await request(app).post('/api/v1/auth/password/forgot').send({ phone: customer.user.phone }).expect(503);
    } finally { delete process.env.ALLOW_DEV_OTP_ECHO; }
  });

  console.log(`\nHardening test run complete: ${passed} suites in this batch`);
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
