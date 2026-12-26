import { Router } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { AppError, ah } from '../lib/errors.js';
import { pageParams, paramString } from '../middleware/validate.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';

export const catalogRouter = Router();

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = 6371, toRad = (d: number) => d * Math.PI / 180;
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return r * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const serviceSelect = { orderBy: { category: 'asc' as const } };

catalogRouter.get('/businesses', ah(async (req, res) => {
  const { q, category, lat, lng, city } = req.query as Record<string, string | undefined>;
  const { page, limit, skip } = pageParams(req.query as Record<string, unknown>);
  const latN = Number(lat), lngN = Number(lng);
  const where: Prisma.LaundryBusinessWhereInput = {
    status: 'ACTIVE',
    ...(city ? { city: { contains: city, mode: 'insensitive' } } : {}),
    ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { description: { contains: q, mode: 'insensitive' } }, { addressLine: { contains: q, mode: 'insensitive' } }] } : {}),
    ...(category ? { services: { some: { category, isActive: true } } } : {})
  };
  const [all, total] = await Promise.all([
    prisma.laundryBusiness.findMany({ where, include: { services: { where: { isActive: true }, ...serviceSelect } } }),
    prisma.laundryBusiness.count({ where })
  ]);
  const mapped = all.map(b => ({ ...b, distanceKm: Number.isFinite(latN) && Number.isFinite(lngN) ? Number(haversineKm(latN, lngN, b.latitude, b.longitude).toFixed(1)) : null }));
  mapped.sort((a, b) => (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999) || b.ratingAverage - a.ratingAverage);
  const paginated = Number.isFinite(latN) ? mapped.slice(skip, skip + limit) : mapped.slice(skip, skip + limit);
  res.json({ items: paginated, total, page, limit });
}));

catalogRouter.get('/businesses/:id', ah(async (req, res) => {
  const business = await prisma.laundryBusiness.findUnique({ where: { id: paramString(req.params.id) }, include: { services: { where: { isActive: true }, ...serviceSelect }, reviews: { take: 10, orderBy: { createdAt: 'desc' }, include: { customer: { select: { name: true } } } } } });
  if (!business || business.status !== 'ACTIVE') throw new AppError(404, 'LAUNDRY_NOT_FOUND', 'Laundry is not active or does not exist');
  res.json(business);
}));

catalogRouter.get('/businesses/:id/services', ah(async (req, res) => {
  const id = paramString(req.params.id);
  const items = await prisma.service.findMany({ where: { businessId: id, isActive: true }, orderBy: { category: 'asc' } });
  res.json({ items, total: items.length });
}));

catalogRouter.get('/services', ah(async (req, res) => {
  const { businessId, category, q } = req.query as Record<string, string | undefined>;
  const items = await prisma.service.findMany({
    where: { isActive: true, business: { status: 'ACTIVE', ...(businessId ? { id: businessId } : {}) }, ...(category ? { category } : {}), ...(q ? { name: { contains: q, mode: 'insensitive' } } : {}) },
    include: { business: { select: { id: true, name: true, ratingAverage: true, city: true, addressLine: true, deliveryFee: true, minimumOrder: true, isOpen: true } } },
    orderBy: [{ category: 'asc' }, { price: 'asc' }]
  });
  res.json({ items, total: items.length });
}));

catalogRouter.get('/promotions', ah(async (_req, res) => {
  const now = new Date();
  const items = await prisma.promotion.findMany({ where: { isActive: true, startsAt: { lte: now }, endsAt: { gte: now }, OR: [{ businessId: null }, { business: { status: 'ACTIVE' } }] }, include: { business: { select: { id: true, name: true } } }, orderBy: { endsAt: 'asc' } });
  res.json({ items });
}));

catalogRouter.get('/reviews/business/:businessId', ah(async (req, res) => {
  const items = await prisma.review.findMany({ where: { businessId: paramString(req.params.businessId) }, include: { customer: { select: { name: true } } }, orderBy: { createdAt: 'desc' }, take: 50 });
  res.json({ items });
}));

catalogRouter.get('/reviews/mine', authenticate, requireRole('CUSTOMER'), ah(async (req, res) => {
  const items = await prisma.review.findMany({ where: { customerId: req.auth!.userId }, include: { business: { select: { id: true, name: true } }, order: { select: { orderNumber: true } } }, orderBy: { createdAt: 'desc' } });
  res.json({ items });
}));

catalogRouter.post('/reviews', authenticate, requireRole('CUSTOMER'), validateBody(z.object({ orderId: z.string().uuid(), rating: z.number().int().min(1).max(5), comment: z.string().max(600).optional() })), ah(async (req, res) => {
  const order = await prisma.order.findFirst({ where: { id: req.body.orderId, customerId: req.auth!.userId } });
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (order.status !== 'DELIVERED') throw new AppError(409, 'ORDER_NOT_DELIVERED', 'You can review an order after it has been delivered');
  const review = await prisma.$transaction(async tx => {
    const created = await tx.review.create({ data: { orderId: order.id, customerId: order.customerId, businessId: order.businessId, rating: req.body.rating, comment: req.body.comment } });
    const agg = await tx.review.aggregate({ where: { businessId: order.businessId }, _avg: { rating: true }, _count: { rating: true } });
    await tx.laundryBusiness.update({ where: { id: order.businessId }, data: { ratingAverage: Number((agg._avg.rating ?? 0).toFixed(2)), ratingCount: agg._count.rating } });
    return created;
  });
  res.status(201).json(review);
}));
