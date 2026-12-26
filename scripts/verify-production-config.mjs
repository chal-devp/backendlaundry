import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const configUrl = pathToFileURL(path.resolve('src/config.ts')).href;
const strongA = cryptoHex('a');
const strongB = cryptoHex('b');
function cryptoHex(ch) { return Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(i * (ch === 'a' ? 7 : 11) + (ch === 'a' ? 3 : 5)) % 16]).join(''); }
// Use real crypto random hex for valid-case secrets so entropy diversity is unquestionable.
import crypto from 'node:crypto';
const goodA = crypto.randomBytes(32).toString('hex');
const goodB = crypto.randomBytes(32).toString('hex');
void strongA; void strongB;

function runConfig(overrides, strip = []) {
  const env = { ...process.env, NODE_ENV: 'production', DATABASE_URL: 'postgresql://postgres:pw@db.internal:5432/laundrygo', PUBLIC_BASE_URL: 'https://api.example.com', CORS_ORIGINS: 'https://admin.example.com', ALLOW_DEV_OTP_ECHO: 'false', OTP_PEPPER: crypto.randomBytes(24).toString('hex'), JWT_ACCESS_SECRET: goodA, JWT_REFRESH_SECRET: goodB, ...overrides };
  for (const k of strip) delete env[k];
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import('${configUrl}').then(() => { console.log('CONFIG_OK'); })`], { env, encoding: 'utf8', timeout: 20_000 });
  return { code: r.status, output: `${r.stdout}\n${r.stderr}` };
}

const cases = [
  ['missing secrets', {}, ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'], false],
  ['known compose fallback secrets', { JWT_ACCESS_SECRET: 'local-compose-access-secret-change-me-32chars', JWT_REFRESH_SECRET: 'local-compose-refresh-secret-change-me-32chars' }, [], false],
  ['identical access and refresh secrets', { JWT_ACCESS_SECRET: goodA, JWT_REFRESH_SECRET: goodA }, [], false],
  ['dev OTP echo enabled in production', { ALLOW_DEV_OTP_ECHO: 'true' }, [], false],
  ['HTTP public base URL in production', { PUBLIC_BASE_URL: 'http://api.example.com' }, [], false],
  ['wildcard CORS in production', { CORS_ORIGINS: '*' }, [], false],
  ['short low-entropy pepper in production', { OTP_PEPPER: 'short-pepper' }, [], false],
  ['valid strong production secrets', {}, [], true]
];

for (const [name, overrides, strip, shouldPass] of cases) {
  const r = runConfig(overrides, strip);
  const passed = shouldPass ? (r.code === 0 && r.output.includes('CONFIG_OK')) : r.code !== 0 && !r.output.includes('CONFIG_OK');
  assert.ok(passed, `${name}: expected ${shouldPass ? 'pass' : 'fail safely'}, got code=${r.code}\n${r.output}`);
  // Ensure child never prints secret environment values in errors.
  for (const val of [overrides.JWT_ACCESS_SECRET, overrides.JWT_REFRESH_SECRET].filter(Boolean)) {
    if (!String(val).startsWith('local-compose')) assert.ok(!r.output.includes(String(val)), `${name}: secret value leaked in startup error output`);
  }
  console.log(`  ✓ [config] ${name} -> ${shouldPass ? 'accepted' : 'rejected safely'}`);
}
