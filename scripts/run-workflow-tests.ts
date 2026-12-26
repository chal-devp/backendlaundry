import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { canTransition } from '../src/domain/orderState.js';

const app = createApp();
let passed = 0;
async function check(name: string, fn: () => Promise<void>) { await fn(); passed++; console.log(`  ✓ [workflow] ${name}`); }
const unique = () => crypto.randomInt(10000000, 99999999).toString();
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function main() {
  const password = process.env.SEED_PASSWORD || 'LaundryGo!123';
  const login = async (e: string) => (await request(app).post('/api/v1/auth/login').send({ identifier: e, password })).body;
  const customer = await login('customer@laundrygo.local'), owner = await login('owner@laundrygo.local');
  const agent1 = await login('agent@laundrygo.local'), agent2 = await login('agent2@laundrygo.local');
  const ch = bearer(customer.accessToken), oh = bearer(owner.accessToken), a1h = bearer(agent1.accessToken), a2h = bearer(agent2.accessToken);
  const bole = await prisma.laundryBusiness.findFirstOrThrow({ where: { slug: 'bole-fresh-press' } });
  const svc = await prisma.service.findFirstOrThrow({ where: { businessId: bole.id, category: 'REGULAR_WASH' } });
  const addresses = (await request(app).get('/api/v1/auth/addresses').set(ch)).body.items;
  let seq = 0;

  async function createOrder(paymentMethod = 'CASH_ON_DELIVERY') {
    seq++;
    const r = await request(app).post('/api/v1/orders').set(ch).send({ businessId: bole.id, pickupAddressId: addresses[0].id, deliveryAddressId: addresses[0].id, pickupAt: new Date(Date.now() + (8 + seq % 10) * 3600_000).toISOString(), paymentMethod, idempotencyKey: `workflow-${process.pid}-${seq}`, items: [{ serviceId: svc.id, clothingCategory: 'MIXED', quantity: 1, weightKg: 3 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body;
  }
  const status = (id: string, s: string, headers = oh) => request(app).post(`/api/v1/business/orders/${id}/status`).set(headers).send({ status: s });

  await check('Concurrent delivery completion settles once: one history, one task completion, one COD ledger entry', async () => {
    const o = await createOrder('CASH_ON_DELIVERY');
    await status(o.id, 'CONFIRMED').expect(200);
    const pk = (await request(app).post(`/api/v1/business/orders/${o.id}/assign-agent`).set(oh).send({ agentId: agent1.user.id, type: 'PICKUP' }).expect(201)).body;
    await request(app).post(`/api/v1/agent/tasks/${pk.id}/accept`).set(a1h).expect(200);
    await request(app).post(`/api/v1/agent/tasks/${pk.id}/progress`).set(a1h).send({ action: 'COLLECTED', collectedCount: 1 }).expect(200);
    await status(o.id, 'RECEIVED_AT_LAUNDRY').expect(200);
    for (const s of ['WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY']) await status(o.id, s).expect(200);
    const dt = (await request(app).post(`/api/v1/business/orders/${o.id}/assign-agent`).set(oh).send({ agentId: agent1.user.id, type: 'DELIVERY' }).expect(201)).body;
    await request(app).post(`/api/v1/agent/tasks/${dt.id}/accept`).set(a1h).expect(200);
    await request(app).post(`/api/v1/agent/tasks/${dt.id}/progress`).set(a1h).send({ action: 'START_DELIVERY' }).expect(200);

    const completions = await Promise.all(Array.from({ length: 5 }, () => request(app).post(`/api/v1/agent/tasks/${dt.id}/progress`).set(a1h).send({ action: 'DELIVERED', recipientName: 'Concurrent Test Recipient' })));
    assert.equal(completions.filter(r => r.status === 200).length, 1, JSON.stringify(completions.map(r => [r.status, r.body])));
    assert.ok(completions.filter(r => r.status === 409).length === 4);
    const finalOrder = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
    assert.equal(finalOrder.status, 'DELIVERED');
    assert.equal(await prisma.orderStatusHistory.count({ where: { orderId: o.id, toStatus: 'DELIVERED' } }), 1);
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id, method: 'CASH_ON_DELIVERY' } });
    assert.equal(payment.status, 'PAID');
    assert.equal(await prisma.paymentTransaction.count({ where: { paymentId: payment.id, type: 'CASH_COLLECTION' } }), 1);
    assert.equal(await prisma.notification.count({ where: { orderId: o.id, type: 'DELIVERY_COMPLETED' } }), 1);
  });

  await check('Concurrent different-agent assignment leaves exactly one active task enforced by DB unique index', async () => {
    const o = await createOrder();
    await status(o.id, 'CONFIRMED').expect(200);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => request(app).post(`/api/v1/business/orders/${o.id}/assign-agent`).set(oh).send({ agentId: i % 2 ? agent1.user.id : agent2.user.id, type: 'PICKUP' })));
    assert.ok(results.every(r => r.status === 201), JSON.stringify(results.map(r => [r.status, r.body])));
    const active = await prisma.deliveryTask.findMany({ where: { orderId: o.id, type: 'PICKUP', status: { in: ['ASSIGNED', 'ACCEPTED', 'IN_PROGRESS'] } } });
    assert.equal(active.length, 1);
    assert.equal(results.filter(r => r.body.id === active[0].id).length > 0, true);
    const allTasks = await prisma.deliveryTask.findMany({ where: { orderId: o.id, type: 'PICKUP' } });
    assert.ok(allTasks.length >= 2, 'Superseded tasks are retained as CANCELLED audit records');
    // Direct DB duplicate insert also blocked by partial unique index.
    await assert.rejects(prisma.deliveryTask.create({ data: { orderId: o.id, agentId: agent1.user.id, type: 'PICKUP', status: 'ASSIGNED', earnings: 50 } }), (e: any) => e?.code === 'P2002');
  });

  await check('Concurrent cancel versus business confirmation maintains a valid monotonic history chain', async () => {
    for (let round = 0; round < 4; round++) {
      const o = await createOrder();
      const [cancel, confirm] = await Promise.all([
        request(app).post(`/api/v1/orders/${o.id}/cancel`).set(ch).send({ reason: 'Concurrent cancel race check' }),
        status(o.id, 'CONFIRMED')
      ]);
      assert.ok([200, 409].includes(cancel.status) && [200, 409].includes(confirm.status));
      const detail = await request(app).get(`/api/v1/orders/${o.id}`).set(ch).expect(200);
      assert.ok(['PENDING', 'CONFIRMED', 'CANCELLED'].includes(detail.body.status));
      const history = detail.body.statusHistory;
      for (let i = 1; i < history.length; i++) assert.ok(canTransition(history[i - 1].toStatus, history[i].toStatus), `Invalid chain ${history[i - 1].toStatus}->${history[i].toStatus}`);
      if (detail.body.status === 'CANCELLED') {
        assert.equal(history.at(-1).toStatus, 'CANCELLED');
        assert.ok(detail.body.payments.every((p: any) => p.status === 'CANCELLED'));
      }
    }
  });

  await check('Unauthorized role/task/status mutations are rejected across boundaries', async () => {
    const o = await createOrder();
    await status(o.id, 'CONFIRMED').expect(200);
    await request(app).post(`/api/v1/business/orders/${o.id}/status`).set(a1h).send({ status: 'CONFIRMED' }).expect(403);
    await request(app).post(`/api/v1/agent/tasks/nonexistent-task/progress`).set(a2h).send({ action: 'DELIVERED' }).expect(404);
    const assigned = (await request(app).post(`/api/v1/business/orders/${o.id}/assign-agent`).set(oh).send({ agentId: agent1.user.id, type: 'PICKUP' }).expect(201)).body;
    // Agent 2 cannot act on Agent 1's task ID (IDOR -> 404)
    await request(app).post(`/api/v1/agent/tasks/${assigned.id}/accept`).set(a2h).expect(404);
    await request(app).post(`/api/v1/agent/tasks/${assigned.id}/progress`).set(a2h).send({ action: 'COLLECTED' }).expect(404);
    // Customer cannot call agent progress
    await request(app).post(`/api/v1/agent/tasks/${assigned.id}/progress`).set(ch).send({ action: 'COLLECTED' }).expect(403);
    // Invalid status query string returns 422 instead of Prisma enum 500
    await request(app).get('/api/v1/business/orders?status=NOT_A_STATUS').set(oh).expect(422);
  });

  await check('Concurrent default-address creation leaves exactly one default flag under DB constraint', async () => {
    const u = (await request(app).post('/api/v1/auth/register').send({ name: 'Default Address Tester', email: `addr-${unique()}@example.test`, phone: `+2519${unique()}`, password: 'AddrPass123', role: 'CUSTOMER' })).body;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => request(app).post('/api/v1/auth/addresses').set(bearer(u.accessToken)).send({ label: `Place ${i}`, line1: `Street ${i} house 10`, city: 'Addis Ababa', latitude: 9 + i * 0.001, longitude: 38.7, contactName: 'Default Tester', contactPhone: u.user.phone, isDefault: true })));
    assert.ok(results.every(r => r.status === 201), JSON.stringify(results.map(r => [r.status, r.body])));
    const defaults = await prisma.address.count({ where: { userId: u.user.id, isDefault: true } });
    assert.equal(defaults, 1);
  });

  console.log(`\nWorkflow concurrency suite passed: ${passed} suites`);
}
main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
