import type { User } from '@prisma/client';

export function publicUser(user: User) {
  return {
    id: user.id, email: user.email, phone: user.phone, name: user.name,
    role: user.role, isActive: user.isActive, phoneVerifiedAt: user.phoneVerifiedAt,
    approvalStatus: user.approvalStatus, approvalNote: user.approvalNote, approvalReviewedAt: user.approvalReviewedAt,
    language: user.language, avatarUrl: user.avatarUrl, createdAt: user.createdAt
  };
}

export function sanitizePayload(payload: unknown, depth = 0): unknown {
  if (depth > 6 || payload === null || payload === undefined) return payload ?? null;
  if (Array.isArray(payload)) return payload.map(v => sanitizePayload(v, depth + 1));
  if (typeof payload === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (/secret|privatekey|password|token|signature/i.test(key) && key !== 'signatureVerified') result[key] = '[redacted]';
      else result[key] = sanitizePayload(value, depth + 1);
    }
    return result;
  }
  return payload;
}
