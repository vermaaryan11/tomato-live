import Anthropic from '@anthropic-ai/sdk';
import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import type { OrderRow } from '../orders/service.js';
import { classifyDelay } from './delay.js';
import { runTool, TOOL_DEFS } from './tools.js';

export interface ToolTrace { tool: string; input: unknown; output: unknown }
export interface SupportAnswer {
  answer: string;
  intent: 'where_is_my_order' | 'why_is_it_late' | 'general';
  engine: 'claude' | 'rules';
  model?: string;
  grounded: true;
  guardrail?: string;
  tool_calls: ToolTrace[];
  facts: { status: string; payment_status: string; eta_at: string | null; eta_minutes: number | null; is_late: boolean; minutes_late: number; delay_reasons: string[] };
}

export function detectIntent(q: string): SupportAnswer['intent'] {
  const s = q.toLowerCase();
  if (/(late|delay|slow|taking (so )?long|why|still not|not (yet )?(arrived|here)|stuck)/.test(s)) return 'why_is_it_late';
  if (/(where|track|status|eta|when|how long|arriv|reach|location)/.test(s)) return 'where_is_my_order';
  return 'general';
}

const STATUS_TEXT: Record<string, string> = {
  PLACED: 'has been placed and is waiting for payment confirmation / the restaurant to accept it',
  ACCEPTED: 'has been accepted by the restaurant and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way to you',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};

const fmtTime = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : null);

/** Template answer composed only from tool outputs. Used without an API key, on LLM failure, or when the guardrail trips. */
function ruleAnswer(intent: SupportAnswer['intent'], facts: SupportAnswer['facts'], rider: any, order: OrderRow): string {
  const parts: string[] = [];
  let statusLine = `Your order ${STATUS_TEXT[facts.status] ?? `is ${facts.status}`}.`;
  if (facts.status === 'PLACED' && facts.payment_status === 'PAID') statusLine = 'Your payment is confirmed and the order is waiting for the restaurant to accept it.';
  if (facts.status === 'READY') statusLine = rider?.assigned ? 'Your food is ready and your rider is heading to the restaurant to pick it up.' : 'Your food is ready and we are assigning the nearest available rider.';
  if (facts.status === 'CANCELLED' && order.cancel_reason) statusLine += ` Reason: ${order.cancel_reason}.`;
  parts.push(statusLine);
  if (rider?.assigned && rider.location && ['READY', 'PICKED_UP'].includes(facts.status)) {
    parts.push(rider.online ? `Your rider's location was updated ${rider.seconds_since_last_ping}s ago.` : `We have temporarily lost your rider's GPS signal (last update ${rider.seconds_since_last_ping}s ago).`);
  }
  if (facts.eta_minutes != null && !['DELIVERED', 'CANCELLED'].includes(facts.status)) {
    parts.push(`Estimated arrival: about ${facts.eta_minutes} min (around ${fmtTime(facts.eta_at)} IST).`);
  }
  if (intent === 'why_is_it_late' || facts.is_late) {
    if (facts.is_late && facts.delay_reasons.length) parts.push(`It is running about ${facts.minutes_late} min behind the promised time, mainly because: ${facts.delay_reasons.slice(0, 2).join('; ').toLowerCase()}.`);
    else if (facts.is_late) parts.push(`It is running about ${facts.minutes_late} min behind the promised time.`);
    else if (intent === 'why_is_it_late') parts.push('Good news: it is currently on track for the promised delivery time.');
  }
  return parts.join(' ');
}

/** Guardrail: reject any LLM answer that asserts a status contradicting the database. */
export function contradictsStatus(answer: string, status: string): string | null {
  const a = answer.toLowerCase();
  const checks: [RegExp, string[]][] = [
    [/\b(has been|was|is|got)\s+(successfully\s+)?delivered\b/, ['DELIVERED']],
    [/\b(has been|was|is)\s+cancel+ed\b/, ['CANCELLED']],
    [/\b(has been|was)\s+picked up\b|\bon (its|the) way to you\b|\bout for delivery\b/, ['PICKED_UP', 'DELIVERED']],
    [/\bfood is ready\b|\bis ready (for pickup|at the restaurant)\b/, ['READY', 'PICKED_UP', 'DELIVERED']],
  ];
  for (const [re, allowed] of checks) {
    const m = a.match(re);
    if (m && !allowed.includes(status)) {
      const pre = a.slice(Math.max(0, (m.index ?? 0) - 25), m.index ?? 0);
      if (/\b(not|n't|once|when|after|until|soon|will)\b[^.]*$/.test(pre)) continue; // "once it is picked up", "hasn't been delivered"
      return `answer asserted "${m[0]}" but status is ${status}`;
    }
  }
  return null;
}

const SYSTEM = `You are Tomato's customer support assistant for live food orders.
Answer ONLY from tool results. Always call get_order_status first, then get_eta and/or get_rider_location for "where is my order", and classify_delay (and get_order_timeline if useful) for "why is it late".
Never guess or invent a status, time, rider detail, or reason that a tool did not return. If data is missing, say so.
Reply in 2-4 short, warm sentences for the customer. Use minutes rather than raw seconds; times are in IST (Asia/Kolkata). Do not mention internal ids, tools, or JSON.`;

let client: Anthropic | null = null;

export async function askSupport(ctx: AppContext, order: OrderRow, question: string): Promise<SupportAnswer> {
  const intent = detectIntent(question);
  const trace: ToolTrace[] = [];
  const call = async (tool: string) => { const out = await runTool(ctx, tool, order.id); trace.push({ tool, input: { order_id: order.id }, output: out }); return out as any; };

  // Ground-truth facts (also what the guardrail checks against)
  const delay = await classifyDelay(ctx, order);
  const facts: SupportAnswer['facts'] = {
    status: order.status, payment_status: order.payment_status, eta_at: delay.eta.eta_at,
    eta_minutes: delay.eta.eta_seconds != null ? Math.max(1, Math.round(delay.eta.eta_seconds / 60)) : null,
    is_late: delay.is_late, minutes_late: delay.minutes_late, delay_reasons: delay.reasons.map((r) => r.label),
  };

  if (config.anthropicApiKey) {
    try {
      client ??= new Anthropic({ apiKey: config.anthropicApiKey, timeout: 25_000, maxRetries: 1 });
      const messages: Anthropic.Beta.BetaMessageParam[] = [
        { role: 'user', content: `Order id: ${order.id}\nCustomer question: ${question.slice(0, 1000)}` },
      ];
      for (let turn = 0; turn < 6; turn++) {
        const res = await client.beta.messages.create({
          model: config.anthropicModel,
          max_tokens: 2048,
          system: SYSTEM,
          tools: TOOL_DEFS,
          messages,
          output_config: { effort: 'low' },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        } as any) as Anthropic.Beta.BetaMessage;
        if (res.stop_reason === 'refusal') break;
        messages.push({ role: 'assistant', content: res.content as any });
        if (res.stop_reason === 'tool_use') {
          const uses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
          const results = await Promise.all(uses.map(async (u) => {
            try {
              // bind to the authorised order regardless of what the model asked for
              const out = await call(u.name);
              return { type: 'tool_result' as const, tool_use_id: u.id, content: JSON.stringify(out) };
            } catch (e: any) {
              return { type: 'tool_result' as const, tool_use_id: u.id, content: `Error: ${e.message}`, is_error: true };
            }
          }));
          messages.push({ role: 'user', content: results });
          continue;
        }
        const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (!text) break;
        if (!trace.length) return finish('rules', 'model answered without calling any tool; replaced with grounded answer');
        const bad = contradictsStatus(text, order.status);
        if (bad) return finish('rules', bad);
        return { answer: text, intent, engine: 'claude', model: res.model, grounded: true, tool_calls: trace, facts };
      }
    } catch (e: any) {
      console.error('[support] LLM unavailable, using rules engine:', e?.message);
    }
  }
  return finish('rules');

  async function finish(engine: 'rules', guardrail?: string): Promise<SupportAnswer> {
    // deterministic agent: same tools, same data, template answer
    if (!trace.some((t) => t.tool === 'get_order_status')) await call('get_order_status');
    if (!trace.some((t) => t.tool === 'get_eta')) await call('get_eta');
    const rider = trace.find((t) => t.tool === 'get_rider_location')?.output ?? (await call('get_rider_location'));
    if (intent === 'why_is_it_late' && !trace.some((t) => t.tool === 'classify_delay')) await call('classify_delay');
    return { answer: ruleAnswer(intent, facts, rider, order), intent, engine, grounded: true, guardrail, tool_calls: trace, facts };
  }
}
