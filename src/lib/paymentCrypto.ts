import crypto from 'node:crypto';

export function canonicalFields(obj: Record<string, string | number | undefined>) {
  return Object.keys(obj)
    .filter(k => k !== 'sign' && k !== 'signature' && obj[k] !== undefined && obj[k] !== '')
    .sort()
    .map(k => `${k}=${obj[k]}`)
    .join('&');
}

/** Accepts PKCS#8 or PKCS#1 PEM (or base64 DER wrapped by caller) without corrupting the PEM label. */
export function normalizePemKey(value: string, kind: 'private' | 'public'): string {
  const normalized = value.replace(/\\n/g, '\n').trim();
  if (!normalized) throw new Error('Empty key');
  if (normalized.includes('-----BEGIN')) {
    if (kind === 'private' && /BEGIN (?:PUBLIC KEY|RSA PUBLIC KEY)/.test(normalized)) throw new Error('Public key supplied for private key configuration');
    if (kind === 'public' && /BEGIN .*PRIVATE KEY/.test(normalized)) throw new Error('Private key supplied for public key configuration');
    return normalized;
  }
  const body = normalized.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(body)) throw new Error('Key is neither valid PEM nor base64 DER');
  const label = kind === 'private' ? 'PRIVATE KEY' : 'PUBLIC KEY';
  const lines = body.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

export function signTelebirrFields(fields: Record<string, string | number>, privateKey: string): string {
  return crypto.sign('RSA-SHA256', Buffer.from(canonicalFields(fields), 'utf8'), normalizePemKey(privateKey, 'private')).toString('base64');
}

export function verifyTelebirrSignature(fields: Record<string, string>, signature: string, publicKey: string): boolean {
  if (!signature) return false;
  try {
    return crypto.verify('RSA-SHA256', Buffer.from(canonicalFields(fields), 'utf8'), normalizePemKey(publicKey, 'public'), Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export function hmacSha256Hex(secret: string, data: Buffer | string) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
