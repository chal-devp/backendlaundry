import http from 'node:http';
import cron from 'node-cron';
import { createApp } from './app.js';
import { env } from './config.js';
import { prisma } from './lib/prisma.js';
import { notifyUser } from './services/notifications.js';
export async function runPickupReminders() {
    const now = new Date();
    const soon = new Date(now.getTime() + 60 * 60_000);
    const orders = await prisma.order.findMany({ where: { status: { in: ['CONFIRMED', 'PICKUP_ASSIGNED'] }, pickupAt: { gte: now, lte: soon } }, select: { id: true, customerId: true, orderNumber: true, pickupAt: true } });
    for (const o of orders) {
        await notifyUser({ userId: o.customerId, orderId: o.id, type: 'PICKUP_REMINDER', title: 'Pickup reminder', body: `Your pickup for ${o.orderNumber} is scheduled within the next hour.`, dedupeKey: `pickup-reminder-${o.id}` });
    }
}
if (process.env.START_SERVER !== 'false') {
    const app = createApp();
    const server = http.createServer(app);
    server.listen(env.PORT, env.HOST, () => console.log(JSON.stringify({ event: 'server_listening', port: env.PORT })));
    const reminderJob = cron.schedule('*/15 * * * *', () => runPickupReminders().catch(() => console.error(JSON.stringify({ event: 'pickup_reminder_job_failed' }))));
    let shuttingDown = false;
    const shutdown = (reason, exitCode = 0) => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        console.log(JSON.stringify({ event: 'shutdown_started', reason }));
        reminderJob.stop();
        const forceTimer = setTimeout(() => { server.closeAllConnections?.(); }, 10_000);
        forceTimer.unref();
        server.close(async (err) => {
            clearTimeout(forceTimer);
            await prisma.$disconnect();
            process.exit(err ? 1 : exitCode);
        });
        setTimeout(() => server.closeIdleConnections?.(), 2_000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('uncaughtException', err => {
        console.error(JSON.stringify({ event: 'uncaught_exception', name: err.name }));
        shutdown('uncaughtException', 1);
    });
    process.on('unhandledRejection', err => {
        console.error(JSON.stringify({ event: 'unhandled_rejection', name: err?.name || 'Error' }));
    });
}
