// Linux development helper: starts an isolated PostgreSQL 17 instance, applies real Prisma migrations,
// seeds roles, runs Supertest end-to-end API verification, and cleans everything up.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(import.meta.resolve('@embedded-postgres/linux-x64'));
const packageDir = path.resolve(path.dirname(entry), '..');
const binDir = path.join(packageDir, 'native', 'bin');
const port = Number(process.env.TEST_PG_PORT || 55433);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'laundrygo-pg-test-'));
const url = `postgresql://postgres@localhost:${port}/postgres?schema=public`;
const env = { ...process.env, DATABASE_URL: url, JWT_ACCESS_SECRET: 'test-access-secret-0123456789abcdef', JWT_REFRESH_SECRET: 'test-refresh-secret-0123456789abcdef', ALLOW_DEV_OTP_ECHO: 'true', SEED_PASSWORD: 'LaundryGo!123', NODE_ENV: 'test', CBE_BIRR_CALLBACK_SECRET: 'test-cbe-webhook-hmac-secret' };
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', timeout: 120_000, killSignal: 'SIGKILL', env, ...opts });

let started = false;
try {
  run(path.join(binDir, 'initdb'), ['-D', dataDir, '-U', 'postgres', '--auth=trust'], { stdio: 'pipe' });
  run(path.join(binDir, 'pg_ctl'), ['-D', dataDir, '-l', path.join(dataDir, 'server.log'), '-o', `-p ${port} -k ${os.tmpdir()}`, 'start']);
  started = true;
  run('node', ['scripts/verify-migration-upgrade.mjs'], { env: { ...env, ALLOW_TEST_SCHEMA_RESET: 'true' } });
  run(path.resolve('node_modules/.bin/prisma'), ['migrate', 'deploy']);
  run(path.resolve('node_modules/.bin/tsx'), ['prisma/seed.ts']);
  run(path.resolve('node_modules/.bin/tsx'), ['scripts/run-integration-tests.ts']);
  run(path.resolve('node_modules/.bin/tsx'), ['scripts/run-hardening-tests.ts']);
  run(path.resolve('node_modules/.bin/tsx'), ['scripts/run-workflow-tests.ts']);
  run(path.resolve('node_modules/.bin/tsx'), ['scripts/run-payment-tests.ts']);
  console.log('Live PostgreSQL integration run completed successfully.');
} finally {
  if (started) {
    try { execFileSync(path.join(binDir, 'pg_ctl'), ['-D', dataDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' }); } catch {}
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
}
