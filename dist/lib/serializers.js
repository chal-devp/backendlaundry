export function publicUser(user) {
    return {
        id: user.id, email: user.email, phone: user.phone, name: user.name,
        role: user.role, isActive: user.isActive, phoneVerifiedAt: user.phoneVerifiedAt,
        approvalStatus: user.approvalStatus, approvalNote: user.approvalNote, approvalReviewedAt: user.approvalReviewedAt,
        language: user.language, avatarUrl: user.avatarUrl, createdAt: user.createdAt
    };
}
export function sanitizePayload(payload, depth = 0) {
    if (depth > 6 || payload === null || payload === undefined)
        return payload ?? null;
    if (Array.isArray(payload))
        return payload.map(v => sanitizePayload(v, depth + 1));
    if (typeof payload === 'object') {
        const result = {};
        for (const [key, value] of Object.entries(payload)) {
            if (/secret|privatekey|password|token|signature/i.test(key) && key !== 'signatureVerified')
                result[key] = '[redacted]';
            else
                result[key] = sanitizePayload(value, depth + 1);
        }
        return result;
    }
    return payload;
}
