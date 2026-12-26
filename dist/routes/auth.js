import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { AppError, ah } from '../lib/errors.js';
import { publicUser } from '../lib/serializers.js';
import { issueSession, revokeRefreshToken, rotateRefreshToken, revokeAllUserSessionsInTx } from '../services/authTokens.js';
import { consumeOtp, createOtpChallenge } from '../services/sms.js';
import { authenticate } from '../middleware/auth.js';
import { validateBody, paramString } from '../middleware/validate.js';
export const authRouter = Router();
export function normalizePhone(phone) {
    const digits = phone.replace(/[\s()-]/g, '');
    if (/^09\d{8}$/.test(digits))
        return `+251${digits.slice(1)}`;
    if (/^2519\d{8}$/.test(digits))
        return `+${digits}`;
    return digits.startsWith('+') ? digits : `+${digits}`;
}
const phoneSchema = z.string().min(8).max(20).transform(normalizePhone).refine(v => /^\+[1-9]\d{7,14}$/.test(v), 'Enter a valid international phone number');
const passwordSchema = z.string().min(8).max(128).regex(/[a-zA-Z]/).regex(/\d/, 'Password must include a letter and a number');
const meta = (req) => ({ ip: req.ip, userAgent: req.headers['user-agent'] });
authRouter.post('/register', validateBody(z.object({
    name: z.string().trim().min(2).max(80), email: z.string().email().transform(e => e.toLowerCase()),
    phone: phoneSchema, password: passwordSchema,
    role: z.enum(['CUSTOMER', 'DELIVERY_AGENT', 'BUSINESS_OWNER']).default('CUSTOMER'),
    businessName: z.string().trim().min(3).max(100).optional(), businessCity: z.string().trim().min(2).max(80).default('Addis Ababa')
})), ah(async (req, res) => {
    const input = req.body;
    if (input.role === 'BUSINESS_OWNER' && !input.businessName)
        throw new AppError(422, 'BUSINESS_NAME_REQUIRED', 'Business name is required for laundry owners');
    const businessName = input.businessName;
    const passwordHash = await bcrypt.hash(input.password, 12);
    const approvalStatus = input.role === 'CUSTOMER' ? 'APPROVED' : 'PENDING';
    const user = await prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
            data: {
                name: input.name, email: input.email, phone: input.phone, passwordHash, role: input.role, approvalStatus,
                ...(input.role === 'BUSINESS_OWNER' ? {
                    ownedBusinesses: { create: {
                            name: businessName, slug: `${businessName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 45)}-${Date.now().toString(36)}`,
                            description: `${input.role === 'BUSINESS_OWNER' ? businessName : ''} laundry services`, phone: input.phone, city: input.businessCity,
                            addressLine: 'Address to be completed', latitude: 9.0054, longitude: 38.7636, status: 'PENDING'
                        } }
                } : {})
            }
        });
        const owned = await tx.laundryBusiness.findFirst({ where: { ownerId: created.id }, select: { id: true } });
        await tx.approvalAuditLog.create({
            data: {
                subjectUserId: created.id, businessId: owned?.id, action: 'REGISTRATION_SUBMITTED',
                toStatus: approvalStatus, reason: approvalStatus === 'PENDING' ? 'Awaiting administrator review' : 'Customer self-registration'
            }
        });
        return created;
    });
    const session = await issueSession(user, meta(req));
    res.status(201).json(session);
}));
authRouter.post('/login', validateBody(z.object({ identifier: z.string().trim().min(3).max(120), password: z.string().min(1).max(128) })), ah(async (req, res) => {
    const { identifier, password } = req.body;
    const emailOrPhone = identifier.includes('@') ? identifier.toLowerCase() : normalizePhone(identifier);
    const user = await prisma.user.findFirst({ where: identifier.includes('@') ? { email: emailOrPhone } : { phone: emailOrPhone } });
    if (!user || !(await bcrypt.compare(password, user.passwordHash)))
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect email/phone or password');
    if (!user.isActive)
        throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been disabled');
    res.json(await issueSession(user, meta(req)));
}));
authRouter.post('/refresh', validateBody(z.object({ refreshToken: z.string().min(20).max(500) })), ah(async (req, res) => {
    res.json(await rotateRefreshToken(req.body.refreshToken, meta(req)));
}));
authRouter.post('/logout', validateBody(z.object({ refreshToken: z.string().max(500).optional() })), ah(async (req, res) => {
    await revokeRefreshToken(req.body?.refreshToken);
    res.json({ loggedOut: true });
}));
authRouter.get('/me', authenticate, ah(async (req, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth.userId } });
    res.json({ user: publicUser(user) });
}));
authRouter.patch('/me', authenticate, validateBody(z.object({
    name: z.string().trim().min(2).max(80).optional(), language: z.enum(['en', 'am']).optional(),
    avatarUrl: z.string().url().nullable().optional(), phone: phoneSchema.optional()
})), ah(async (req, res) => {
    const current = await prisma.user.findUniqueOrThrow({ where: { id: req.auth.userId } });
    if (req.body.phone && req.body.phone !== current.phone) {
        throw new AppError(422, 'PHONE_CHANGE_REQUIRES_OTP', 'Phone number changes require OTP verification through /auth/phone/request-code');
    }
    const { phone: _ignored, ...safeFields } = req.body;
    const user = await prisma.user.update({ where: { id: current.id }, data: safeFields });
    res.json({ user: publicUser(user) });
}));
authRouter.post('/password/change', authenticate, validateBody(z.object({ currentPassword: z.string().min(1).max(128), newPassword: passwordSchema })), ah(async (req, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth.userId } });
    if (!(await bcrypt.compare(req.body.currentPassword, user.passwordHash)))
        throw new AppError(400, 'WRONG_PASSWORD', 'Current password is incorrect');
    const hash = await bcrypt.hash(req.body.newPassword, 12);
    await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: user.id }, data: { passwordHash: hash } });
        await revokeAllUserSessionsInTx(tx, user.id);
    });
    res.json({ changed: true, requiresLogin: true });
}));
authRouter.post('/phone/request-code', authenticate, validateBody(z.object({ phone: phoneSchema.optional() })), ah(async (req, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth.userId } });
    const phone = req.body.phone || user.phone;
    // Do not overwrite verified user.phone until the OTP for this specific user is consumed.
    const result = await createOtpChallenge(phone, 'PHONE_VERIFY', user.id);
    res.status(202).json(result);
}));
authRouter.post('/phone/verify', authenticate, validateBody(z.object({ phone: phoneSchema, code: z.string().regex(/^\d{6}$/) })), ah(async (req, res) => {
    await consumeOtp(req.body.phone, 'PHONE_VERIFY', req.body.code, req.auth.userId);
    const user = await prisma.user.update({ where: { id: req.auth.userId }, data: { phone: req.body.phone, phoneVerifiedAt: new Date() } });
    res.json({ user: publicUser(user) });
}));
authRouter.post('/password/forgot', validateBody(z.object({ phone: phoneSchema })), ah(async (req, res) => {
    const user = await prisma.user.findUnique({ where: { phone: req.body.phone } });
    if (!user)
        return res.status(202).json({ expiresIn: 600, message: 'If an account uses this phone number, a reset code was requested.' });
    const result = await createOtpChallenge(user.phone, 'PASSWORD_RESET', user.id);
    res.status(202).json({ expiresIn: result.expiresIn, message: 'If an account uses this phone number, a reset code was requested.', ...(result.debugCode ? { debugCode: result.debugCode } : {}) });
}));
authRouter.post('/password/reset', validateBody(z.object({ phone: phoneSchema, code: z.string().regex(/^\d{6}$/), newPassword: passwordSchema })), ah(async (req, res) => {
    const challenge = await consumeOtp(req.body.phone, 'PASSWORD_RESET', req.body.code);
    const user = await prisma.user.findUnique({ where: { phone: req.body.phone } });
    if (!user || (challenge.userId && challenge.userId !== user.id))
        throw new AppError(400, 'OTP_INVALID_OR_EXPIRED', 'Verification code is invalid or expired');
    const hash = await bcrypt.hash(req.body.newPassword, 12);
    await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: user.id }, data: { passwordHash: hash, phoneVerifiedAt: new Date() } });
        await revokeAllUserSessionsInTx(tx, user.id);
    });
    res.json({ reset: true });
}));
const addressSchema = z.object({
    label: z.string().trim().min(1).max(40), line1: z.string().trim().min(3).max(200), line2: z.string().max(200).optional(),
    city: z.string().trim().min(2).max(80), state: z.string().max(80).optional(), postalCode: z.string().max(20).optional(),
    latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
    contactName: z.string().trim().min(2).max(80), contactPhone: phoneSchema,
    instructions: z.string().max(300).optional(), isDefault: z.boolean().default(false)
});
authRouter.get('/addresses', authenticate, ah(async (req, res) => {
    res.json({ items: await prisma.address.findMany({ where: { userId: req.auth.userId }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] }) });
}));
authRouter.post('/addresses', authenticate, validateBody(addressSchema), ah(async (req, res) => {
    const item = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw `SELECT "id" FROM "User" WHERE "id" = ${req.auth.userId} FOR UPDATE`;
        if (req.body.isDefault)
            await tx.address.updateMany({ where: { userId: req.auth.userId, isDefault: true }, data: { isDefault: false } });
        return tx.address.create({ data: { ...req.body, userId: req.auth.userId } });
    });
    res.status(201).json(item);
}));
authRouter.patch('/addresses/:id', authenticate, validateBody(addressSchema.partial()), ah(async (req, res) => {
    const existing = await prisma.address.findFirst({ where: { id: paramString(req.params.id), userId: req.auth.userId } });
    if (!existing)
        throw new AppError(404, 'ADDRESS_NOT_FOUND', 'Address not found');
    const item = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw `SELECT "id" FROM "User" WHERE "id" = ${req.auth.userId} FOR UPDATE`;
        if (req.body.isDefault)
            await tx.address.updateMany({ where: { userId: req.auth.userId, isDefault: true }, data: { isDefault: false } });
        return tx.address.update({ where: { id: existing.id }, data: req.body });
    });
    res.json(item);
}));
authRouter.delete('/addresses/:id', authenticate, ah(async (req, res) => {
    const result = await prisma.address.deleteMany({ where: { id: paramString(req.params.id), userId: req.auth.userId } });
    if (!result.count)
        throw new AppError(404, 'ADDRESS_NOT_FOUND', 'Address not found');
    res.status(204).end();
}));
