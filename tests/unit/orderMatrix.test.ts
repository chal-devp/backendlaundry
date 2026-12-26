import { describe, expect, it } from 'vitest';
import type { OrderStatus } from '@prisma/client';
import { ORDER_FLOW, assertTransition, canTransition } from '../../src/domain/orderState.js';

const ALL_STATUSES: OrderStatus[] = [
  'PENDING', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKED_UP', 'RECEIVED_AT_LAUNDRY',
  'WASHING', 'DRYING', 'IRONING', 'READY_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'REJECTED'
];

describe('exhaustive order transition matrix', () => {
  it('allows only explicitly adjacent edges (plus customer cancellation / pre-assignment rejection)', () => {
    for (const from of ALL_STATUSES) {
      for (const to of ALL_STATUSES) {
        const expectedEdges = new Set(['PENDING:CONFIRMED','PENDING:CANCELLED','PENDING:REJECTED','CONFIRMED:PICKUP_ASSIGNED','CONFIRMED:CANCELLED','PICKUP_ASSIGNED:PICKED_UP','PICKUP_ASSIGNED:CONFIRMED','PICKED_UP:RECEIVED_AT_LAUNDRY','RECEIVED_AT_LAUNDRY:WASHING','WASHING:DRYING','DRYING:IRONING','IRONING:READY_FOR_DELIVERY','READY_FOR_DELIVERY:OUT_FOR_DELIVERY','OUT_FOR_DELIVERY:DELIVERED']);
        expect(canTransition(from, to), `${from}->${to}`).toBe(expectedEdges.has(`${from}:${to}`));
      }
    }
    expect(ORDER_FLOW).toHaveLength(11);
  });

  it('enforces role capabilities across all transitions', () => {
    for (const from of ALL_STATUSES) for (const to of ALL_STATUSES) {
      let customerOk = (from === 'PENDING' || from === 'CONFIRMED') && to === 'CANCELLED';
      try { assertTransition(from, to, 'CUSTOMER'); expect(customerOk, `customer ${from}->${to}`).toBe(true); } catch { expect(customerOk, `customer ${from}->${to}`).toBe(false); }

      let agentOk = viaAgentEdge(from, to);
      try { assertTransition(from, to, 'DELIVERY_AGENT', true); expect(agentOk).toBe(true); } catch { expect(agentOk).toBe(false); }
      if (agentOk) expect(() => assertTransition(from, to, 'DELIVERY_AGENT', false)).toThrow();
    }
  });
});

function viaAgentEdge(from: OrderStatus, to: OrderStatus) {
  return (from === 'PICKUP_ASSIGNED' && to === 'PICKED_UP') || (from === 'READY_FOR_DELIVERY' && to === 'OUT_FOR_DELIVERY') || (from === 'OUT_FOR_DELIVERY' && to === 'DELIVERED');
}
