import { describe, expect, it } from 'vitest';
import { Prisma, ServiceUnit } from '@prisma/client';
import { ORDER_FLOW, canTransition, assertTransition, progressPercent } from '../../src/domain/orderState.js';
import { calculateLines, calculateTotals } from '../../src/domain/pricing.js';

describe('canonical order state machine', () => {
  it('contains the 11 required statuses in exact order', () => {
    expect(ORDER_FLOW).toEqual(['PENDING','CONFIRMED','PICKUP_ASSIGNED','PICKED_UP','RECEIVED_AT_LAUNDRY','WASHING','DRYING','IRONING','READY_FOR_DELIVERY','OUT_FOR_DELIVERY','DELIVERED']);
  });
  it('rejects skipping statuses and forbidden customer/agent progressions', () => {
    expect(canTransition('PENDING', 'WASHING')).toBe(false);
    expect(() => assertTransition('PENDING', 'WASHING', 'BUSINESS_OWNER')).toThrow();
    expect(() => assertTransition('PENDING', 'WASHING', 'CUSTOMER')).toThrow();
    expect(() => assertTransition('PICKUP_ASSIGNED', 'PICKED_UP', 'DELIVERY_AGENT', false)).toThrow();
    expect(() => assertTransition('PICKUP_ASSIGNED', 'PICKED_UP', 'DELIVERY_AGENT', true)).not.toThrow();
    expect(() => assertTransition('OUT_FOR_DELIVERY', 'DELIVERED', 'BUSINESS_OWNER')).toThrow();
    expect(progressPercent('DELIVERED')).toBe(100);
  });
});

describe('server-side pricing', () => {
  const services = [
    { id: 'kg', name: 'Wash', unit: ServiceUnit.PER_KG, price: new Prisma.Decimal(100), isActive: true },
    { id: 'item', name: 'Shoes', unit: ServiceUnit.PER_ITEM, price: new Prisma.Decimal(300), isActive: true }
  ];
  it('calculates per-kg and per-item lines and rejects bad weights', () => {
    const lines = calculateLines([{ serviceId: 'kg', clothingCategory: 'MIXED', quantity: 1, weightKg: 4.5 }, { serviceId: 'item', clothingCategory: 'SHOES', quantity: 2, weightKg: 99 }], services);
    expect(lines[0].lineTotal.toNumber()).toBe(450);
    expect(lines[1].lineTotal.toNumber()).toBe(600);
    expect(() => calculateLines([{ serviceId: 'kg', clothingCategory: 'MIXED', quantity: 1, weightKg: 0 }], services)).toThrow();
  });
  it('applies express delivery multiplier and capped promo discount', () => {
    const lines = calculateLines([{ serviceId: 'kg', clothingCategory: 'MIXED', quantity: 1, weightKg: 6 }], services);
    const totals = calculateTotals(lines, 60, 100, 20, 100, 'EXPRESS');
    expect(totals.subtotal.toNumber()).toBe(600);
    expect(totals.deliveryFee.toNumber()).toBe(90);
    expect(totals.discount.toNumber()).toBe(100);
    expect(totals.total.toNumber()).toBe(590);
  });
});
