import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { getOrderRow, orderView } from '../orders/service.js';
import { classifyDelay } from './delay.js';

/**
 * Tools the support agent may call. Each reads REAL data; the agent has no other source of truth.
 * The order id is bound server-side to the order the caller is authorised for, so the model cannot
 * read someone else's order even if it is prompt-injected into asking.
 */
export const TOOL_DEFS = [
  { name: 'get_order_status', description: 'Current status, payment status, items, total, timestamps and promised delivery time of the order.', input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'get_rider_location', description: 'Assigned rider (if any), their last GPS position, seconds since last ping and whether they are online.', input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'get_eta', description: 'Live ETA for the order: stage, seconds remaining, expected arrival time, remaining distance, and whether it is late versus the promise.', input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'get_order_timeline', description: 'Chronological audit events for the order (payment, status changes, offers sent/expired/declined, rider assignment).', input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'classify_delay', description: 'Deterministic delay analysis: is it late, by how many minutes, and evidence-backed reasons (kitchen, rider shortage, declined offers, GPS loss, traffic, surge).', input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
];

export async function runTool(ctx: AppContext, name: string, boundOrderId: string): Promise<unknown> {
  const o = await getOrderRow(ctx.pool, boundOrderId);
  switch (name) {
    case 'get_order_status': {
      const v = await orderView(ctx, o);
      return { order_id: v.id, status: v.status, payment_status: v.payment_status, total: v.total, currency: v.currency, items: v.items, promised_at: v.promised_at, timestamps: v.timestamps, cancel_reason: v.cancel_reason };
    }
    case 'get_rider_location': {
      if (!o.rider_id) return { assigned: false, note: o.status === 'READY' ? 'Food is ready; dispatch is finding the nearest available rider' : 'A rider is assigned once the food is ready' };
      const loc = await ctx.loc.get(o.rider_id);
      const age = loc ? Math.round((Date.now() - loc.ts) / 1000) : null;
      return { assigned: true, rider_id: o.rider_id, location: loc ? { lat: loc.lat, lng: loc.lng } : null, seconds_since_last_ping: age, online: age != null && age <= config.riderOfflineSec };
    }
    case 'get_eta': return (await orderView(ctx, o)).eta;
    case 'get_order_timeline': {
      const r = await ctx.pool.query('SELECT type, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id DESC LIMIT 40', [o.id]);
      return { events: r.rows.reverse().map((e) => ({ at: e.created_at, type: e.type, data: e.data })) };
    }
    case 'classify_delay': { const d = await classifyDelay(ctx, o); return { ...d, eta: undefined }; }
    default: throw new Error(`Unknown tool ${name}`);
  }
}
