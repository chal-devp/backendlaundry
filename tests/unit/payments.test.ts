import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalFields, normalizePemKey, signTelebirrFields, verifyTelebirrSignature } from '../../src/lib/paymentCrypto.js';
import { assertPaymentTransition, isPaymentTransitionAllowed } from '../../src/domain/paymentState.js';

describe('payment crypto and state machine', () => {
  const fields = { appid: 'app', out_trade_no: 'order-1', total_amount: '250.00', merchatcode: 'm1' };

  for (const type of ['pkcs8', 'pkcs1'] as const) {
    it(`signs and verifies Telebirr payloads with ${type.toUpperCase()} PEM keys`, () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const priv = privateKey.export({ type, format: 'pem' }).toString();
      const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const sig = signTelebirrFields(fields, priv);
      expect(verifyTelebirrSignature(fields, sig, pub)).toBe(true);
      expect(verifyTelebirrSignature({ ...fields, total_amount: '251.00' }, sig, pub)).toBe(false);
      expect(normalizePemKey(priv.replace(/\n/g, '\\n'), 'private')).toContain('PRIVATE KEY-----');
    });
  }

  it('wraps base64 DER keys and rejects PEM type confusion', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const der = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    expect(normalizePemKey(der, 'private')).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(() => normalizePemKey(publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'private')).toThrow();
  });

  it('enforces payment status transition graph', () => {
    expect(isPaymentTransitionAllowed('PENDING', 'PROCESSING')).toBe(true);
    expect(isPaymentTransitionAllowed('PROCESSING', 'REQUIRES_ACTION')).toBe(true);
    expect(isPaymentTransitionAllowed('REQUIRES_ACTION', 'PAID')).toBe(true);
    expect(isPaymentTransitionAllowed('PAID', 'REFUND_PROCESSING')).toBe(true);
    expect(isPaymentTransitionAllowed('REFUND_PROCESSING', 'REFUNDED')).toBe(true);
    expect(isPaymentTransitionAllowed('FAILED', 'PAID')).toBe(false);
    expect(isPaymentTransitionAllowed('CANCELLED', 'PAID')).toBe(false);
    expect(isPaymentTransitionAllowed('REFUNDED', 'PAID')).toBe(false);
    expect(() => assertPaymentTransition('CANCELLED', 'PAID')).toThrow();
  });
});
