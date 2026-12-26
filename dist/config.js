import 'dotenv/config';
import { z } from 'zod';
import { validateJwtSecrets } from './lib/secretPolicy.js';
const schema = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(8080),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1),
    // Development defaults are deliberately named placeholders and rejected by production policy below.
    JWT_ACCESS_SECRET: z.string().min(32).default('local-development-access-secret-not-for-production-0123456789'),
    JWT_REFRESH_SECRET: z.string().min(32).default('local-development-refresh-secret-not-for-production-9876543210'),
    OTP_PEPPER: z.string().min(16).default('local-only-otp-pepper-change-me'),
    ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(15),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
    CORS_ORIGINS: z.string().default('http://localhost:8080,http://127.0.0.1:8080'),
    PUBLIC_BASE_URL: z.string().url().default('http://localhost:8080'),
    PAYMENT_RETURN_URL: z.string().default('laundrygo://payment/result'),
    ALLOW_DEV_OTP_ECHO: z.string().transform(v => v === 'true').default('false'),
    PAYMENT_HTTP_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(30_000),
    PAYMENT_ATTEMPT_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(3600).default(90),
    OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
    OTP_HOURLY_LIMIT: z.coerce.number().int().min(1).max(100).default(5),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).optional(),
    TWILIO_ACCOUNT_SID: z.string().optional(),
    TWILIO_AUTH_TOKEN: z.string().optional(),
    TWILIO_FROM_NUMBER: z.string().optional(),
    TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),
    FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
    GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
    TELEBIRR_CHECKOUT_URL: z.string().optional(),
    TELEBIRR_APP_ID: z.string().optional(),
    TELEBIRR_SHORT_CODE: z.string().optional(),
    TELEBIRR_MERCHANT_CODE: z.string().optional(),
    TELEBIRR_PRIVATE_KEY: z.string().optional(),
    TELEBIRR_PUBLIC_KEY: z.string().optional(),
    TELEBIRR_GATEWAY_TIMEOUT: z.string().default('60m'),
    CBE_BIRR_CHECKOUT_URL: z.string().optional(),
    CBE_BIRR_MERCHANT_ID: z.string().optional(),
    CBE_BIRR_TERMINAL_ID: z.string().optional(),
    CBE_BIRR_SECRET_KEY: z.string().optional(),
    CBE_BIRR_CALLBACK_SECRET: z.string().optional(),
    TELEBIRR_REFUND_URL: z.string().optional(),
    CBE_BIRR_REFUND_URL: z.string().optional()
});
const result = schema.safeParse(process.env);
if (!result.success) {
    // Report field paths only — never include secret values from invalid environment entries.
    const fields = [...new Set(result.error.issues.map(i => i.path.join('.') || 'environment'))].join(', ');
    throw new Error(`Invalid environment configuration for: ${fields}`);
}
const parsed = result.data;
const production = parsed.NODE_ENV === 'production';
const secretErrors = validateJwtSecrets({ accessSecret: parsed.JWT_ACCESS_SECRET, refreshSecret: parsed.JWT_REFRESH_SECRET, otpPepper: parsed.OTP_PEPPER, production });
if (production) {
    if (parsed.ALLOW_DEV_OTP_ECHO)
        secretErrors.push('ALLOW_DEV_OTP_ECHO must be false in production');
    if (!parsed.PUBLIC_BASE_URL.startsWith('https://'))
        secretErrors.push('PUBLIC_BASE_URL must use HTTPS in production');
}
const corsOrigins = parsed.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean);
if (production && corsOrigins.includes('*'))
    secretErrors.push('CORS_ORIGINS must not contain wildcard * in production');
if (secretErrors.length)
    throw new Error(`Unsafe environment configuration: ${secretErrors.join('; ')}`);
export const env = { ...parsed, corsOrigins };
