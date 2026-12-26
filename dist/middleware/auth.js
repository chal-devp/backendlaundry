import jwt from 'jsonwebtoken';
import { env } from '../config.js';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../lib/errors.js';
export const authenticate = async (req, _res, next) => {
    try {
        const header = req.headers.authorization;
        if (!header?.startsWith('Bearer '))
            throw new AppError(401, 'UNAUTHORIZED', 'Bearer access token is required');
        const token = header.slice(7);
        let decoded;
        try {
            decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, { issuer: 'laundrygo-api', audience: 'laundrygo-client' });
        }
        catch (err) {
            if (err instanceof jwt.TokenExpiredError)
                throw new AppError(401, 'TOKEN_EXPIRED', 'Access token is expired');
            throw new AppError(401, 'INVALID_TOKEN', 'Access token is invalid');
        }
        if (decoded.type !== 'access' || !decoded.sub)
            throw new AppError(401, 'INVALID_TOKEN', 'Invalid token type');
        const user = await prisma.user.findUnique({ where: { id: decoded.sub }, select: { id: true, role: true, isActive: true, tokenVersion: true, approvalStatus: true } });
        if (!user || !user.isActive)
            throw new AppError(401, 'ACCOUNT_DISABLED', 'Account is unavailable or disabled');
        // Tokens issued before migration have no tv claim and are treated as version 0 for data compatibility.
        if ((decoded.tv ?? 0) !== user.tokenVersion)
            throw new AppError(401, 'SESSION_REVOKED', 'Session was invalidated; please sign in again');
        req.auth = { userId: user.id, role: user.role, approvalStatus: user.approvalStatus };
        next();
    }
    catch (e) {
        next(e);
    }
};
export function requireRole(...roles) {
    return (req, _res, next) => {
        if (!req.auth)
            return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
        if (!roles.includes(req.auth.role))
            return next(new AppError(403, 'FORBIDDEN', 'Your role cannot perform this action'));
        next();
    };
}
export function requireApprovedOperator(req, _res, next) {
    if (!req.auth)
        return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    if (req.auth.approvalStatus === 'APPROVED')
        return next();
    if (req.auth.approvalStatus === 'PENDING')
        return next(new AppError(403, 'ACCOUNT_PENDING_APPROVAL', 'Your account is awaiting administrator approval'));
    return next(new AppError(403, 'ACCOUNT_REJECTED', 'Account approval was not granted. Check your profile for review details.'));
}
