import crypto from 'node:crypto';
import { env } from '../config.js';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../lib/errors.js';

const cfg = (key: string) => process.env[key] ?? (env as Record<string, unknown>)[key];
const devEchoEnabled = () => String(cfg('ALLOW_DEV_OTP_ECHO') ?? false) === 'true';

const hashCode = (code: string) => crypto.createHmac('sha256', env.OTP_PEPPER).update(code).digest('hex');

export async function sendSms(to: string, body: string): Promise<boolean> {
  const sid = cfg('TWILIO_ACCOUNT_SID') as string | undefined, token = cfg('TWILIO_AUTH_TOKEN') as string | undefined, from = cfg('TWILIO_FROM_NUMBER') as string | undefined, msgSid = cfg('TWILIO_MESSAGING_SERVICE_SID') as string | undefined;
  if (!sid || !token || (!from && !msgSid)) return false;
  const params = new URLSearchParams({ To: to, Body: body });
  if (from) params.set('From', from); else params.set('MessagingServiceSid', msgSid!);
  let res: Response;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params, signal: AbortSignal.timeout(15_000)
    });
  } catch {
    throw new AppError(502, 'SMS_PROVIDER_UNREACHABLE', 'SMS provider could not be reached');
  }
  if (!res.ok) throw new AppError(502, 'SMS_PROVIDER_ERROR', 'SMS provider could not send the message');
  return true;
}

export async function createOtpChallenge(phone: string, purpose: 'PHONE_VERIFY' | 'PASSWORD_RESET', userId?: string, expiresMinutes = 10) {
  const now = new Date();
  const latest = await prisma.otpChallenge.findFirst({ where: { phone, purpose }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  const cooldownMs = env.OTP_RESEND_COOLDOWN_SECONDS * 1000;
  if (latest && now.getTime() - latest.createdAt.getTime() < cooldownMs) {
    const retryAfterSeconds = Math.ceil((latest.createdAt.getTime() + cooldownMs - now.getTime()) / 1000);
    throw new AppError(429, 'OTP_RESEND_TOO_SOON', `Please wait ${retryAfterSeconds} seconds before requesting another code`, { retryAfterSeconds });
  }
  const recentCount = await prisma.otpChallenge.count({ where: { phone, purpose, createdAt: { gt: new Date(now.getTime() - 3600_000) } } });
  if (recentCount >= env.OTP_HOURLY_LIMIT) throw new AppError(429, 'OTP_HOURLY_LIMIT', 'Too many verification codes requested for this phone number. Try again later.');

  const code = crypto.randomInt(100000, 1000000).toString();
  const challenge = await prisma.$transaction(async tx => {
    await tx.otpChallenge.updateMany({ where: { phone, purpose, consumedAt: null }, data: { consumedAt: now } });
    return tx.otpChallenge.create({ data: { phone, purpose, userId, codeHash: hashCode(code), expiresAt: new Date(now.getTime() + expiresMinutes * 60_000) } });
  });
  try {
    const smsSent = await sendSms(phone, purpose === 'PHONE_VERIFY' ? `Your LaundryGo verification code is ${code}. It expires in 10 minutes.` : `Your LaundryGo password reset code is ${code}. It expires in 10 minutes.`);
    if (!smsSent && !devEchoEnabled()) {
      throw new AppError(503, 'SMS_NOT_CONFIGURED', 'SMS delivery is not configured. Set Twilio credentials on the server.');
    }
    return { expiresIn: 600, smsSent, ...(devEchoEnabled() ? { debugCode: code } : {}) };
  } catch (e) {
    // Never leave an undeliverable active code behind or block retry with cooldown.
    await prisma.otpChallenge.delete({ where: { id: challenge.id } }).catch(() => undefined);
    throw e;
  }
}

export async function consumeOtp(phone: string, purpose: string, code: string, expectedUserId?: string) {
  const challenge = await prisma.otpChallenge.findFirst({
    where: { phone, purpose, consumedAt: null, ...(expectedUserId ? { userId: expectedUserId } : {}) },
    orderBy: { createdAt: 'desc' }
  });
  if (!challenge || challenge.expiresAt <= new Date()) throw new AppError(400, 'OTP_INVALID_OR_EXPIRED', 'Verification code is invalid, expired, or already used');
  if (challenge.attempts >= 5) throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many verification attempts; request a new code');
  const expected = Buffer.from(challenge.codeHash, 'hex');
  const actual = Buffer.from(hashCode(code), 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    await prisma.otpChallenge.updateMany({ where: { id: challenge.id, consumedAt: null, attempts: { lt: 5 } }, data: { attempts: { increment: 1 } } });
    throw new AppError(400, 'OTP_INVALID_OR_EXPIRED', 'Verification code is invalid, expired, or already used');
  }
  // Atomic single-use claim: concurrent submissions with the same valid code cannot both pass.
  const claimed = await prisma.otpChallenge.updateMany({
    where: { id: challenge.id, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } },
    data: { consumedAt: new Date() }
  });
  if (!claimed.count) throw new AppError(400, 'OTP_ALREADY_USED', 'Verification code was already used');
  return challenge;
}
