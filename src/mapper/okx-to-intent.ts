import crypto from 'node:crypto';
import type { OrderIntent, SignedDecision } from '../engine/types.js';
import type { ToolClassification } from '../proxy/tool-classifier.js';

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
}

function bool(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return undefined;
}

function mapSingleOrder(
  classification: ToolClassification,
  args: Record<string, unknown>,
  index = 0
): OrderIntent {
  const intentId = `int_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}${index > 0 ? `_${index}` : ''}`;
  const inst =
    str(args.instId) ??
    str(args.instrument) ??
    str(args.ccy) ??
    str(args.algoId) ??
    'UNKNOWN';

  const rawSide = str(args.side)?.toLowerCase();
  const side = rawSide === 'buy' || rawSide === 'sell' ? rawSide : undefined;

  const rawOrdType = str(args.ordType)?.toLowerCase();
  let orderType: OrderIntent['order_type'] = 'limit';
  if (classification.action === 'WRITE_LEVERAGE') orderType = 'leverage';
  else if (classification.action === 'WRITE_TRANSFER') orderType = 'transfer';
  else if (classification.action === 'WRITE_ADMIN') orderType = 'admin';
  else if (classification.action === 'WRITE_CANCEL') orderType = 'cancel';
  else if (classification.action === 'WRITE_BOT_OR_EARN') orderType = 'bot';
  else if (classification.toolName.includes('_algo_') || classification.toolName.includes('move_stop')) orderType = 'algo';
  else if (rawOrdType === 'market' || rawOrdType === 'optimal_limit_ioc') orderType = 'market';
  else orderType = 'limit';

  const qty = num(args.sz) ?? num(args.newSz) ?? num(args.qty) ?? num(args.amt);
  const limitPrice =
    num(args.px) ??
    num(args.newPx) ??
    num(args.ordPx) ??
    num(args.limit_price);
  const stopPrice =
    num(args.slTriggerPx) ??
    num(args.tpTriggerPx) ??
    num(args.triggerPx);

  // Bot / earn / transfer tools often specify quote investment directly in USDT/USD
  const directNotional =
    num(args.quoteSz) ??
    num(args.investment) ??
    num(args.totalInvestment) ??
    num(args.investAmt) ??
    (classification.action === 'WRITE_TRANSFER' ? num(args.amt) : undefined) ??
    (classification.action === 'WRITE_BOT_OR_EARN' ? num(args.amt) : undefined);

  // OKX spot market buy orders with tgtCcy=quote_ccy (default for spot market buys) interpret sz as quote currency (USDT)
  const tgtCcy = str(args.tgtCcy)?.toLowerCase();
  let notionalUsd = directNotional;
  if (
    notionalUsd === undefined &&
    classification.category === 'spot' &&
    orderType === 'market' &&
    side === 'buy' &&
    tgtCcy !== 'base_ccy' &&
    qty !== undefined
  ) {
    notionalUsd = qty;
  }

  const rawTdMode = str(args.tdMode)?.toLowerCase() ?? str(args.mgnMode)?.toLowerCase();
  const marginMode =
    rawTdMode === 'cross' || rawTdMode === 'isolated' || rawTdMode === 'cash' ? rawTdMode : undefined;

  return {
    intent_id: intentId,
    venue: 'okx',
    category: classification.category,
    tool_name: classification.toolName,
    instrument: inst,
    side,
    qty,
    notional_usd: notionalUsd,
    order_type: orderType,
    limit_price: limitPrice,
    stop_price: stopPrice,
    reduce_only: bool(args.reduceOnly),
    leverage: num(args.lever) ?? num(args.leverage),
    margin_mode: marginMode,
    client_order_id: str(args.clOrdId) ?? `a2m${crypto.randomBytes(8).toString('hex')}`,
    raw_args: args,
  };
}

export function mapOkxToolCallToIntents(
  classification: ToolClassification,
  args: Record<string, unknown>
): OrderIntent[] {
  if (classification.action === 'WRITE_BATCH' && Array.isArray(args.orders)) {
    return args.orders.map((item, idx) =>
      mapSingleOrder(classification, (item && typeof item === 'object' ? item : {}) as Record<string, unknown>, idx)
    );
  }
  return [mapSingleOrder(classification, args, 0)];
}

/**
 * Formats a rejected or pending SignedDecision as a structured MCP tool error response
 * that LLM agents can parse deterministically to self-correct or request approval.
 */
export function formatGuardRejectionForMcp(signed: SignedDecision): {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
} {
  const d = signed.decision;
  const payload = {
    ok: false,
    guard: '@a2m-protocol/okx-guard',
    protocol: 'a2m/v0.4',
    verdict: d.verdict,
    code: d.code,
    message: d.message,
    decision_id: d.decision_id,
    mandate_id: d.mandate_id,
    instrument: d.instrument,
    estimated_notional_usd: d.estimated_notional_usd,
    reference_price: d.reference_price,
    rule_checks: d.rule_checks,
    signature: signed.signature,
    key_id: d.key_id,
  };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}
