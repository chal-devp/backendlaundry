import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ah } from '../lib/errors.js';
import { authenticate } from '../middleware/auth.js';
import { validateBody, paramString } from '../middleware/validate.js';
import { createOrderSchema } from './orders.js';
import { assertTransition } from '../domain/orderState.js';

export const notificationsRouter = Router();
notificationsRouter.use(authenticate);

notificationsRouter.get('/', ah(async (req, res) => {
  const limit = Math.min(100, Number(req.query.limit) || 50);
  const [items, unreadCount] = await Promise.all([
    prisma.notification.findMany({ where: { userId: req.auth!.userId }, orderBy: { createdAt: 'desc' }, take: limit }),
    prisma.notification.count({ where: { userId: req.auth!.userId, readAt: null } })
  ]);
  res.json({ items, unreadCount });
}));
notificationsRouter.post('/:id/read', ah(async (req, res) => {
  const item = await prisma.notification.updateMany({ where: { id: paramString(req.params.id), userId: req.auth!.userId }, data: { readAt: new Date() } });
  res.json({ updated: item.count > 0, count: item.count });
}));
notificationsRouter.post('/read-all', ah(async (req, res) => {
  await prisma.notification.updateMany({ where: { userId: req.auth!.userId, readAt: null }, data: { readAt: new Date() } });
  res.json({ updated: true });
}));
notificationsRouter.post('/devices', validateBody(z.object({ token: z.string().min(20).max(500), platform: z.string().default('android') })), ah(async (req, res) => {
  const device = await prisma.deviceToken.upsert({ where: { token: req.body.token }, create: { token: req.body.token, userId: req.auth!.userId, platform: req.body.platform }, update: { userId: req.auth!.userId, platform: req.body.platform, updatedAt: new Date() } });
  res.json({ id: device.id, registered: true });
}));
notificationsRouter.delete('/devices/:token', ah(async (req, res) => {
  await prisma.deviceToken.deleteMany({ where: { token: paramString(req.params.token), userId: req.auth!.userId } });
  res.status(204).end();
}));

export const supportRouter = Router();
supportRouter.use(authenticate);
supportRouter.get('/', ah(async (req, res) => {
  res.json({ items: await prisma.supportTicket.findMany({ where: { userId: req.auth!.userId }, orderBy: { createdAt: 'desc' } }) });
}));
supportRouter.post('/', validateBody(z.object({ subject: z.string().trim().min(3).max(120), message: z.string().trim().min(5).max(1500) })), ah(async (req, res) => {
  const ticket = await prisma.supportTicket.create({ data: { ...req.body, userId: req.auth!.userId } });
  res.status(201).json(ticket);
}));
