import { describe, expect, it } from 'vitest';
import { validateJwtSecrets } from '../../src/lib/secretPolicy.js';

const strongA = 'aB3$9fK2mQ8vR5tN7pL4xC6zH1jD0sW3eY8uI5oP2qT6rV9b'.repeat(2).slice(0, 96);
const strongB = 'zY8#4mN7qW2pL5vX9cR3kJ6hG1sD0fT8uB4eA7iO2pQ5wE9r'.repeat(2).slice(0, 96);

describe('secret strength policy', () => {
  it('rejects known Compose placeholders and short secrets in production', () => {
    const errors = validateJwtSecrets({ accessSecret: 'local-compose-access-secret-change-me-32chars', refreshSecret: 'local-compose-refresh-secret-change-me-32chars', otpPepper: 'local-only-otp-pepper-change-me', production: true });
    expect(errors.length).toBeGreaterThanOrEqual(4);
  });
  it('rejects equal access and refresh secrets', () => {
    expect(validateJwtSecrets({ accessSecret: strongA, refreshSecret: strongA, otpPepper: strongB, production: true })).toContain('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different');
  });
  it('rejects low-entropy repeated production secrets', () => {
    const errors = validateJwtSecrets({ accessSecret: 'a'.repeat(96), refreshSecret: strongB, otpPepper: strongA, production: true });
    expect(errors.some(e => e.includes('diversity') || e.includes('placeholder'))).toBe(true);
  });
  it('accepts distinct high-entropy production secrets and remains convenient in dev', () => {
    expect(validateJwtSecrets({ accessSecret: strongA, refreshSecret: strongB, otpPepper: '0123456789abcdef0123456789abcdef', production: true })).toEqual([]);
    expect(validateJwtSecrets({ accessSecret: 'local-development-access-secret-not-for-production-0123456789', refreshSecret: 'local-development-refresh-secret-not-for-production-9876543210', otpPepper: 'local-only-otp-pepper-change-me', production: false })).toEqual([]);
  });
});
