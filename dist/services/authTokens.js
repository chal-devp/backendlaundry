import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config.js';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../lib/errors.js';
import { publicUser } from '../lib/serializers.js';
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
function signAccessToken(user) {
    return jwt.sign({ role: user.role, type: 'access', tv: user.tokenVersion }, env.JWT_ACCESS_SECRET, {
        subject: user.id, issuer: 'laundrygo-api', audience: 'laundrygo-client', expiresIn: env.ACCESS_TOKEN_TTL_MINUTES * 60
    });
}
export async function issueSession(user, meta) {
    const refreshToken = crypto.randomBytes(48).toString('base64url');
    const refreshExpiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86400_000);
    await prisma.refreshToken.create({
        data: { userId: user.id, tokenHash: hashToken(refreshToken), tokenVersion: user.tokenVersion, expiresAt: refreshExpiresAt, createdByIp: meta?.ip, userAgent: meta?.userAgent?.slice(0, 250) }
    });
    return { accessToken: signAccessToken(user), refreshToken, tokenType: 'Bearer', expiresIn: env.ACCESS_TOKEN_TTL_MINUTES * 60, user: publicUser(user) };
}
export async function rotateRefreshToken(rawToken, meta) {
    const initial = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(rawToken) }, select: { id: true, userId: true } });
    if (!initial)
        throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is invalid or expired');
    class ClaimConflict extends Error {
    }
    try {
        return await prisma.$transaction(async (tx) => {
            const now = new Date();
            // Atomic compare-and-set claim prevents two concurrent refresh calls from both succeeding.
            const claim = await tx.refreshToken.updateMany({
                where: { id: initial.id, revokedAt: null, expiresAt: { gt: now } },
                data: { revokedAt: now }
            });
            if (!claim.count)
                throw new ClaimConflict();
            const row = await tx.refreshToken.findUniqueOrThrow({ where: { id: initial.id }, include: { user: true } });
            if (!row.user.isActive || row.tokenVersion !== row.user.tokenVersion)
                throw new AppError(401, 'SESSION_REVOKED', 'Session was invalidated; please sign in again');
            const nextRaw = crypto.randomBytes(48).toString('base64url');
            const next = await tx.refreshToken.create({
                data: {
                    userId: row.userId, tokenHash: hashToken(nextRaw), tokenVersion: row.user.tokenVersion,
                    expiresAt: new Date(now.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 86400_000),
                    createdByIp: meta?.ip, userAgent: meta?.userAgent?.slice(0, 250)
                }
            });
            await tx.refreshToken.update({ where: { id: row.id }, data: { replacedById: next.id } });
            const user = await tx.user.findUniqueOrThrow({ where: { id: row.userId } });
            return { accessToken: signAccessToken(user), refreshToken: nextRaw, tokenType: 'Bearer', expiresIn: env.ACCESS_TOKEN_TTL_MINUTES * 60, user: publicUser(user) };
        });
    }
    catch (e) {
        if (!(e instanceof ClaimConflict))
            throw e;
        const fresh = await prisma.refreshToken.findUnique({ where: { id: initial.id } });
        if (fresh?.revokedAt) {
            // Reuse outside transaction commits cleanly so family revocation is not rolled back.
            await prisma.refreshToken.updateMany({ where: { userId: initial.userId, revokedAt: null }, data: { revokedAt: new Date() } });
            throw new AppError(401, 'TOKEN_REUSE_DETECTED', 'Session reuse detected; all active sessions were revoked');
        }
        throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is expired or unavailable');
    }
}
export async function revokeRefreshToken(rawToken, userId) {
    if (rawToken)
        await prisma.refreshToken.updateMany({ where: { tokenHash: hashToken(rawToken), revokedAt: null }, data: { revokedAt: new Date() } });
    if (userId)
        await prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}
/** Revokes both access tokens (via tokenVersion) and all refresh tokens across all devices. */
export async function revokeAllUserSessionsInTx(tx, userId) {
    await tx.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } });
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}
