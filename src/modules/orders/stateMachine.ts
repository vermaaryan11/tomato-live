import { AppError, badRequest, conflict, forbidden } from '../../lib/errors.js';
import type { Principal } from '../../lib/auth.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof STATUSES)[number];
export const TERMINAL: OrderStatus[] = ['DELIVERED', 'CANCELLED'];

/** The only legal edges. Anything else is rejected with 409 ILLEGAL_TRANSITION. */
export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

/** Cancellation rules: who may cancel from which state. */
export const CANCEL_RULES: Record<string, OrderStatus[]> = {
  customer: ['PLACED', 'ACCEPTED'],             // before the kitchen finishes
  restaurant: ['PLACED', 'ACCEPTED', 'READY'],  // reject / out of stock, but not once food left the store
  admin: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'], // ops override (e.g. undeliverable)
  rider: [],                                    // riders reject offers, they never cancel orders
};

export interface OrderLike {
  status: OrderStatus; customer_id: string; restaurant_id: string; rider_id: string | null; payment_status: string;
}

export function parseStatus(input: unknown): OrderStatus {
  const s = String(input ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const norm = s === 'PICKEDUP' ? 'PICKED_UP' : s === 'CANCELED' ? 'CANCELLED' : s;
  if (!(STATUSES as readonly string[]).includes(norm)) {
    throw badRequest('INVALID_STATUS', `status must be one of ${STATUSES.join(', ')}`, { received: input });
  }
  return norm as OrderStatus;
}

/** Throws a descriptive AppError unless `who` may move `order` to `to`. Pure: no I/O. */
export function assertTransition(order: OrderLike, to: OrderStatus, who: Principal): void {
  const from = order.status;
  if (!TRANSITIONS[from].includes(to)) {
    throw conflict('ILLEGAL_TRANSITION', `Cannot move order from ${from} to ${to}`, { from, to, allowed: TRANSITIONS[from] });
  }
  const isAdmin = who.role === 'admin';
  if (to === 'CANCELLED') {
    const allowedFrom = CANCEL_RULES[who.role] ?? [];
    const owns =
      isAdmin ||
      (who.role === 'customer' && who.id === order.customer_id) ||
      (who.role === 'restaurant' && who.id === order.restaurant_id);
    if (!owns) throw forbidden('You can only cancel your own orders');
    if (!allowedFrom.includes(from)) {
      throw conflict('ILLEGAL_TRANSITION', `A ${who.role} cannot cancel an order in status ${from}`, { from, to, cancellable_from: allowedFrom });
    }
    return;
  }
  if (to === 'ACCEPTED' || to === 'READY') {
    if (!isAdmin && !(who.role === 'restaurant' && who.id === order.restaurant_id)) {
      throw forbidden(`Only the order's restaurant can mark it ${to}`);
    }
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_NOT_COMPLETED', 'Order cannot be accepted until payment succeeds (payment.succeeded webhook)');
    }
    return;
  }
  // PICKED_UP, DELIVERED: the assigned rider
  if (!order.rider_id) throw conflict('RIDER_NOT_ASSIGNED', `Order has no assigned rider yet; cannot mark ${to}`);
  if (!isAdmin && !(who.role === 'rider' && who.id === order.rider_id)) {
    throw forbidden(`Only the assigned rider can mark the order ${to}`);
  }
}
