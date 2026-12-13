import type { AccountSnapshot, OpenOrderSnapshot, OrderIntent, PositionSnapshot } from '../engine/types.js';

export type DownstreamToolCaller = (
  name: string,
  args: Record<string, unknown>
) => Promise<{
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}>;

function extractJson(
  res: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  } | null
): unknown {
  if (!res || res.isError) return null;
  if (res.structuredContent !== undefined && res.structuredContent !== null) {
    return res.structuredContent;
  }
  if (!Array.isArray(res.content)) return null;
  for (const item of res.content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      try {
        return JSON.parse(item.text);
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * Unwraps both flat OKX v5 responses (`{ data: [...] }`) and @okx_ai/okx-trade-mcp v1.5+
 * envelopes (`{ tool, ok, data: { endpoint, requestTime, data: [...] } }`).
 */
function asArray(val: unknown, depth = 0): Record<string, unknown>[] {
  if (depth > 4 || val === null || val === undefined) return [];
  if (Array.isArray(val)) return val as Record<string, unknown>[];
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (rec.error === true || rec.ok === false) return [];
    if (Array.isArray(rec.data)) return rec.data as Record<string, unknown>[];
    if (rec.data && typeof rec.data === 'object') {
      const nested = asArray(rec.data, depth + 1);
      if (nested.length > 0) return nested;
    }
    if (Array.isArray(rec.orders)) return rec.orders as Record<string, unknown>[];
    if (Array.isArray(rec.positions)) return rec.positions as Record<string, unknown>[];
    // Single object row fallback (e.g. direct ticker object)
    if (typeof rec.instId === 'string' || typeof rec.totalEq === 'string') {
      return [rec];
    }
  }
  return [];
}

function toNum(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Fetches live reference price, contract multiplier, current positions, and resting open orders
 * from the downstream okx-trade-mcp server BEFORE executing any write tool.
 * This closes the 86% stateless-agent breach vector without touching OKX API credentials.
 */
export async function fetchLiveOkxSnapshot(
  callDownstream: DownstreamToolCaller,
  intent: OrderIntent,
  availableTools: Set<string>
): Promise<AccountSnapshot> {
  const captured_at = new Date().toISOString();
  let reference_price: number | undefined;
  let contract_multiplier = 1;
  let equity_usd: number | undefined;
  let available_margin_usd: number | undefined;
  const positions: PositionSnapshot[] = [];
  const open_orders: OpenOrderSnapshot[] = [];

  const safeCall = async (tool: string, args: Record<string, unknown>) => {
    if (!availableTools.has(tool)) return null;
    try {
      return extractJson(await callDownstream(tool, args));
    } catch {
      return null;
    }
  };

  const inst = intent.instrument;
  const isDeriv = intent.category === 'swap' || intent.category === 'futures';

  // 1. Live reference / mark price + contract value multiplier (ctVal)
  if (inst && inst !== 'UNKNOWN') {
    const [tickerRaw, markRaw, instSpecRaw] = await Promise.all([
      safeCall('market_get_ticker', { instId: inst }),
      isDeriv ? safeCall('market_get_mark_price', { instId: inst, instType: intent.category.toUpperCase() }) : Promise.resolve(null),
      isDeriv ? safeCall('market_get_instruments', { instId: inst, instType: intent.category.toUpperCase() }) : Promise.resolve(null),
    ]);

    const markRow = asArray(markRaw)[0];
    const tickerRow = asArray(tickerRaw)[0];
    reference_price =
      toNum(markRow?.markPx) ??
      toNum(tickerRow?.last) ??
      toNum(tickerRow?.askPx) ??
      toNum(tickerRow?.bidPx);

    const specRow = asArray(instSpecRaw)[0];
    const ctVal = toNum(specRow?.ctVal);
    if (ctVal && ctVal > 0) {
      contract_multiplier = ctVal;
    }
  }

  // 2. Account balance, live positions, and resting open orders
  const ordersTool =
    intent.category === 'swap'
      ? 'swap_get_orders'
      : intent.category === 'futures'
        ? 'futures_get_orders'
        : 'spot_get_orders';

  const [balRaw, posRaw, ordRaw] = await Promise.all([
    safeCall('account_get_balance', {}),
    safeCall('account_get_positions', {}),
    safeCall(ordersTool, inst && inst !== 'UNKNOWN' ? { instId: inst } : {}),
  ]);

  const balRow = asArray(balRaw)[0];
  if (balRow) {
    equity_usd = toNum(balRow.totalEq) ?? toNum(balRow.adjEq);
    available_margin_usd = toNum(balRow.availEq);
  }

  for (const row of asArray(posRaw)) {
    const posInst = String(row.instId ?? '');
    const qty = toNum(row.pos) ?? 0;
    if (!posInst || qty === 0) continue;
    const notional =
      toNum(row.notionalUsd) ??
      Math.abs(qty * (toNum(row.markPx) ?? toNum(row.avgPx) ?? reference_price ?? 0));
    const rawSide = String(row.posSide ?? 'net').toLowerCase();
    positions.push({
      instrument: posInst,
      side: rawSide === 'long' || rawSide === 'short' ? rawSide : 'net',
      qty: Math.abs(qty),
      notional_usd: Math.abs(notional),
      leverage: toNum(row.lever),
    });
  }

  for (const row of asArray(ordRaw)) {
    const ordInst = String(row.instId ?? '');
    const sz = toNum(row.sz) ?? 0;
    const filled = toNum(row.accFillSz) ?? 0;
    const remaining = Math.max(0, sz - filled);
    const px = toNum(row.px) ?? reference_price ?? 0;
    const mult = ordInst.toUpperCase() === inst.toUpperCase() ? contract_multiplier : 1;
    open_orders.push({
      order_id: String(row.ordId ?? row.clOrdId ?? ''),
      instrument: ordInst,
      side: String(row.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy',
      remaining_qty: remaining,
      price: px > 0 ? px : undefined,
      notional_usd: Math.abs(remaining * mult * px),
      reduce_only: String(row.reduceOnly ?? '').toLowerCase() === 'true',
    });
  }

  return {
    captured_at,
    reference_price,
    contract_multiplier,
    equity_usd,
    available_margin_usd,
    positions,
    open_orders,
    source: reference_price !== undefined ? 'downstream_mcp' : 'fallback',
  };
}
