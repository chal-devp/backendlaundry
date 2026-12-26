import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import fs from 'node:fs';
import { env } from './config.js';
import { prisma } from './lib/prisma.js';
import { errorHandler, notFound } from './lib/errors.js';
import { authRouter } from './routes/auth.js';
import { catalogRouter } from './routes/catalog.js';
import { ordersRouter } from './routes/orders.js';
import { paymentWebhooksRouter, paymentsRouter } from './routes/payments.js';
import { agentRouter } from './routes/agent.js';
import { businessRouter } from './routes/business.js';
import { adminRouter } from './routes/admin.js';
import { notificationsRouter, supportRouter } from './routes/notifications.js';
export function createApp() {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);
    app.use(helmet({
        contentSecurityPolicy: {
            directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'https:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"] }
        }
    }));
    app.use(compression());
    app.use(cors({ origin: env.corsOrigins, methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'] }));
    app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'laundrygo-api', timestamp: new Date().toISOString() }));
    app.get('/ready', async (_req, res) => { try {
        await prisma.$queryRaw `SELECT 1`;
        res.json({ status: 'ready' });
    }
    catch {
        res.status(503).json({ status: 'not_ready' });
    } });
    const api = express.Router();
    api.use(rateLimit({ windowMs: 15 * 60_000, limit: 1200, standardHeaders: true, legacyHeaders: false }));
    const authLimit = Number(process.env.AUTH_RATE_LIMIT_MAX) || (env.NODE_ENV === 'test' ? 1000 : 40);
    const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: authLimit, standardHeaders: true, legacyHeaders: false });
    const phoneLimiter = rateLimit({ windowMs: 15 * 60_000, limit: Number(process.env.PHONE_RATE_LIMIT_MAX) || 30, standardHeaders: true, legacyHeaders: false });
    api.use((req, res, next) => { if (req.headers.authorization)
        res.setHeader('Cache-Control', 'no-store'); next(); });
    api.use('/payments/webhooks', paymentWebhooksRouter);
    api.use(express.json({ limit: '1mb' }));
    api.use('/auth/login', authLimiter);
    api.use('/auth/register', authLimiter);
    api.use('/auth/password', authLimiter);
    api.use('/auth/phone', phoneLimiter);
    api.use('/auth/refresh', authLimiter);
    api.use('/auth', authRouter);
    api.use('/', catalogRouter);
    api.use('/orders', ordersRouter);
    api.use('/payments', paymentsRouter);
    api.use('/agent', agentRouter);
    api.use('/business', businessRouter);
    api.use('/admin', adminRouter);
    api.use('/notifications', notificationsRouter);
    api.use('/support', supportRouter);
    api.get('/openapi.json', (_req, res) => {
        const candidates = [path.resolve(process.cwd(), 'public/openapi.json'), path.resolve(process.cwd(), '../docs/openapi.json')];
        const file = candidates.find(p => fs.existsSync(p));
        if (!file)
            return res.status(404).json({ error: { code: 'SPEC_NOT_BUILT', message: 'OpenAPI file not generated yet' } });
        res.type('application/json').send(fs.readFileSync(file, 'utf8'));
    });
    app.use('/api/v1', api);
    const adminDir = path.resolve(process.cwd(), 'public/admin');
    app.use('/admin', express.static(adminDir, { index: 'index.html', maxAge: env.NODE_ENV === 'production' ? '1h' : 0 }));
    app.get('/api/docs', (_req, res) => res.redirect('/api/v1/openapi.json'));
    app.use(notFound);
    app.use(errorHandler);
    return app;
}
