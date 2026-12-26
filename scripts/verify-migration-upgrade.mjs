// Verifies real upgrade compatibility from 0_init with pre-existing rows and duplicate active records.
// Test-only script: drops public schema afterwards, guarded to local temporary Postgres + explicit env flag.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

if (process.env.ALLOW_TEST_SCHEMA_RESET !== 'true') throw new Error('Refusing schema reset outside test harness');
const rawUrl = process.env.DATABASE_URL;
const parsed = new URL(rawUrl);
if (!['localhost', '127.0.0.1'].includes(parsed.hostname)) throw new Error('Refusing non-local database in upgrade test');

const req = createRequire(import.meta.resolve('embedded-postgres'));
const { Client } = req('pg');
parsed.searchParams.delete('schema');
const client = new Client({ connectionString: parsed.toString() });
await client.connect();

try {
  const initSql = fs.readFileSync('prisma/migrations/0_init/migration.sql', 'utf8');
  await client.query(initSql);
  await client.query(`CREATE TABLE "_prisma_migrations" (
    "id" VARCHAR(36) PRIMARY KEY NOT NULL, "checksum" VARCHAR(64) NOT NULL, "finished_at" TIMESTAMPTZ,
    "migration_name" VARCHAR(255) NOT NULL, "logs" TEXT, "rolled_back_at" TIMESTAMPTZ,
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(), "applied_steps_count" INTEGER NOT NULL DEFAULT 0)`);
  const checksum = crypto.createHash('sha256').update(initSql).digest('hex');
  await client.query(`INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name, started_at, applied_steps_count) VALUES ($1,$2,now(),'0_init',now(),1)`, [crypto.randomUUID(), checksum]);

  // Baseline users (including privileged roles created before approval workflow existed).
  for (const [id, role, n] of [['legacy-owner','BUSINESS_OWNER',1],['legacy-customer','CUSTOMER',2],['legacy-agent-1','DELIVERY_AGENT',3],['legacy-agent-2','DELIVERY_AGENT',4]]) {
    await client.query(`INSERT INTO "User" (id, email, phone, "passwordHash", name, role, "updatedAt") VALUES ($1,$2,$3,'legacy-hash',$4,$5,now())`, [id, `legacy-${n}@example.test`, `+25191100010${n}`, `Legacy User ${n}`, role]);
  }
  await client.query(`INSERT INTO "LaundryBusiness" (id, "ownerId", name, slug, description, phone, "addressLine", latitude, longitude, status, "updatedAt") VALUES ('legacy-shop','legacy-owner','Legacy Shop','legacy-shop-slug','Existing shop','+251115550000','Legacy street',9.0,38.7,'ACTIVE',now())`);
  const snap = JSON.stringify({ line1: 'Legacy address', city: 'Addis Ababa' });
  await client.query(`INSERT INTO "Order" (id, "orderNumber", "customerId", "businessId", "pickupAddressSnapshot", "deliveryAddressSnapshot", "pickupLatitude", "pickupLongitude", "deliveryLatitude", "deliveryLongitude", "pickupAt", subtotal, "deliveryFee", total, "paymentMethod", "updatedAt") VALUES ('legacy-order','LG-LEGACY-1','legacy-customer','legacy-shop',$1,$2,9,38.7,9.01,38.71,now()+interval '1 day',100,20,120,'CASH_ON_DELIVERY',now())`, [snap, snap]);

  // Legacy duplicates that were legal before the partial unique indexes existed.
  await client.query(`INSERT INTO "Payment" (id, "orderId", "customerId", method, status, amount, "idempotencyKey", "updatedAt") VALUES ('legacy-pay-1','legacy-order','legacy-customer','CASH_ON_DELIVERY','PENDING',120,'legacy-pay-key-1',now()), ('legacy-pay-2','legacy-order','legacy-customer','CASH_ON_DELIVERY','PENDING',120,'legacy-pay-key-2',now() + interval '1 second')`);
  await client.query(`INSERT INTO "DeliveryTask" (id, "orderId", "agentId", type, status, earnings, "updatedAt") VALUES ('legacy-task-1','legacy-order','legacy-agent-1','PICKUP','ASSIGNED',40,now()), ('legacy-task-2','legacy-order','legacy-agent-2','PICKUP','ASSIGNED',40,now() + interval '1 second')`);
  await client.query(`INSERT INTO "Address" (id, "userId", label, line1, city, latitude, longitude, "contactName", "contactPhone", "isDefault", "updatedAt") VALUES ('legacy-addr-1','legacy-customer','Home','Street 1','Addis Ababa',9,38.7,'Legacy','+251911000102',true,now()), ('legacy-addr-2','legacy-customer','Office','Street 2','Addis Ababa',9,38.7,'Legacy','+251911000102',true,now())`);

  execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], { stdio: 'inherit', env: process.env });

  assert.equal((await client.query(`SELECT count(*)::int c FROM "User" WHERE id LIKE 'legacy-%'`)).rows[0].c, 4, 'No legacy users deleted');
  const legacyUser = (await client.query(`SELECT "approvalStatus", "tokenVersion" FROM "User" WHERE id='legacy-customer'`)).rows[0];
  assert.equal(legacyUser.approvalStatus, 'APPROVED', 'Existing users default to APPROVED to preserve operations');
  assert.equal(legacyUser.tokenVersion, 0);

  const payStats = (await client.query(`SELECT count(*) FILTER (WHERE status IN ('PENDING','PROCESSING','REQUIRES_ACTION'))::int active, count(*) FILTER (WHERE status='CANCELLED')::int cancelled, count(*)::int total FROM "Payment" WHERE "orderId"='legacy-order'`)).rows[0];
  assert.deepEqual(payStats, { active: 1, cancelled: 1, total: 2 });
  const taskStats = (await client.query(`SELECT count(*) FILTER (WHERE status IN ('ASSIGNED','ACCEPTED','IN_PROGRESS'))::int active, count(*) FILTER (WHERE status='CANCELLED')::int cancelled, count(*)::int total FROM "DeliveryTask" WHERE "orderId"='legacy-order'`)).rows[0];
  assert.deepEqual(taskStats, { active: 1, cancelled: 1, total: 2 });
  const addrStats = (await client.query(`SELECT count(*) FILTER (WHERE "isDefault"=true)::int defaults, count(*)::int total FROM "Address" WHERE "userId"='legacy-customer'`)).rows[0];
  assert.deepEqual(addrStats, { defaults: 1, total: 2 });

  const indexes = (await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1)`, [['Payment_one_active_per_order_key','DeliveryTask_one_active_per_order_type_key','Address_one_default_per_user_key']])).rows;
  assert.equal(indexes.length, 3, 'All three partial unique indexes created');

  // Database-level enforcement independent of application code (SQLSTATE 23505 unique_violation).
  await assert.rejects(client.query(`INSERT INTO "Payment" (id,"orderId","customerId",method,status,amount,"updatedAt") VALUES ('dup-block','legacy-order','legacy-customer','CASH_ON_DELIVERY','PENDING',50,now())`), e => e.code === '23505');
  await assert.rejects(client.query(`INSERT INTO "DeliveryTask" (id,"orderId","agentId",type,status,"updatedAt") VALUES ('dup-task-block','legacy-order','legacy-agent-1','PICKUP','ASSIGNED',now())`), e => e.code === '23505');
  await assert.rejects(client.query(`INSERT INTO "Address" (id,"userId",label,line1,city,latitude,longitude,"contactName","contactPhone","isDefault","updatedAt") VALUES ('dup-addr-block','legacy-customer','X','X street','Addis Ababa',9,38,'X','+251911000102',true,now())`), e => e.code === '23505');

  const migrations = await client.query(`SELECT "migration_name" FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL ORDER BY "started_at"`);
  assert.equal(migrations.rows.length, 2);
  console.log('  ✓ [migration] Upgrade from 0_init preserved legacy rows, cancelled duplicate open records safely, and enforced partial unique indexes (SQLSTATE 23505)');

  // Reset ONLY the isolated temporary database so the full suite also tests a clean install from zero.
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
} finally {
  await client.end();
}
