import { Prisma, ServiceUnit } from '@prisma/client';
import { AppError } from '../lib/errors.js';

export interface PriceableService {
  id: string; name: string; unit: ServiceUnit; price: Prisma.Decimal | number; isActive: boolean;
}
export interface PriceItemInput {
  serviceId: string; clothingCategory: string; quantity: number; weightKg: number;
}
export interface PricedLine {
  serviceId: string; serviceName: string; clothingCategory: string; quantity: number;
  weightKg: Prisma.Decimal; unit: ServiceUnit; unitPrice: Prisma.Decimal; lineTotal: Prisma.Decimal;
}

export function calculateLines(input: PriceItemInput[], services: PriceableService[]): PricedLine[] {
  if (!input.length || input.length > 40) throw new AppError(422, 'INVALID_ITEMS', 'Choose between 1 and 40 service lines');
  const byId = new Map(services.map(s => [s.id, s]));
  const grouped = new Map<string, PriceItemInput>();
  for (const item of input) {
    const key = `${item.serviceId}:${item.clothingCategory}`;
    const prev = grouped.get(key);
    grouped.set(key, prev ? { ...item, quantity: prev.quantity + item.quantity, weightKg: Number((prev.weightKg + item.weightKg).toFixed(2)) } : item);
  }
  return [...grouped.values()].map(item => {
    const svc = byId.get(item.serviceId);
    if (!svc || !svc.isActive) throw new AppError(422, 'SERVICE_UNAVAILABLE', `Selected service ${item.serviceId} is unavailable for this laundry`);
    const price = new Prisma.Decimal(svc.price);
    if (svc.unit === ServiceUnit.PER_KG) {
      if (!Number.isFinite(item.weightKg) || item.weightKg <= 0 || item.weightKg > 500) throw new AppError(422, 'INVALID_WEIGHT', 'Weight must be between 0.1 and 500 kg per line');
    } else if (!Number.isInteger(item.quantity) || item.quantity <= 0 || item.quantity > 200) {
      throw new AppError(422, 'INVALID_QUANTITY', 'Quantity must be a whole number between 1 and 200 per item-priced service');
    }
    const units = svc.unit === ServiceUnit.PER_KG ? new Prisma.Decimal(item.weightKg) : new Prisma.Decimal(item.quantity);
    const lineTotal = price.mul(units).toDecimalPlaces(2);
    return {
      serviceId: svc.id, serviceName: svc.name, clothingCategory: item.clothingCategory,
      quantity: Math.max(1, Math.round(item.quantity || 1)), weightKg: new Prisma.Decimal(Number(item.weightKg.toFixed(2))),
      unit: svc.unit, unitPrice: price, lineTotal
    };
  });
}

export function calculateTotals(lines: PricedLine[], deliveryFee: Prisma.Decimal | number, minOrder: Prisma.Decimal | number, discountPercent = 0, maxDiscount = 0, deliveryPreference = 'STANDARD') {
  const subtotal = lines.reduce((acc, l) => acc.add(l.lineTotal), new Prisma.Decimal(0));
  if (subtotal.lt(minOrder)) throw new AppError(422, 'MINIMUM_ORDER', `Minimum order for this laundry is ETB ${Number(minOrder).toFixed(2)}`);
  const delivery = deliveryPreference === 'EXPRESS'
    ? new Prisma.Decimal(deliveryFee).mul(1.5).toDecimalPlaces(2)
    : new Prisma.Decimal(deliveryFee);
  const rawDiscount = subtotal.mul(discountPercent).div(100);
  const discount = maxDiscount > 0 ? Prisma.Decimal.min(rawDiscount, maxDiscount) : rawDiscount;
  const roundedDiscount = discount.toDecimalPlaces(2);
  const total = Prisma.Decimal.max(0, subtotal.add(delivery).sub(roundedDiscount)).toDecimalPlaces(2);
  return { subtotal, deliveryFee: delivery, discount: roundedDiscount, total };
}
