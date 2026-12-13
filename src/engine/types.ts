import type { SignedDecision as ProtocolSignedDecision } from '@a2m-protocol/sdk';

export type Verdict = 'ACCEPT' | 'RESIZE' | 'REJECT' | 'PENDING_APPROVAL';

export type EnforcementMode = 'client_hook' | 'external_oms' | 'custodial_fairx' | 'venue_verified';

export type OkxCategory =
  | 'spot'
  | 'swap'
  | 'futures'
  | 'option'
  | 'grid'
  | 'dca'
  | 'smart_portfolio'
  | 'earn'
  | 'transfer'
  | 'account_admin'
  | 'unknown';

/** Official A2M v0.4 rule rejection & operational codes (https://a2m.dev/specification/v0.4/errors/). */
export type A2MErrorCode =
  | 'A2M_FAT_FINGER_NOTIONAL'
  | 'A2M_MAX_ORDER_NOTIONAL'
  | 'A2M_BUDGET'
  | 'A2M_POSITION_LIMIT'
  | 'A2M_MAX_OPEN'
  | 'A2M_INSTRUMENT'
  | 'A2M_PRICE_COLLAR'
  | 'A2M_RATE_LIMIT'
  | 'A2M_KILL_HALT'
  | 'A2M_LEVERAGE'
  | 'A2M_UNSUPPORTED_PRODUCT'
  | 'A2M_ORDER_TYPE'
  | 'A2M_REDUCE_ONLY'
  | 'A2M_STALE_PRICE'
  | 'A2M_INVALID_INTENT'
  | 'A2M_PENDING_APPROVAL'
  | 'A2M_APPROVAL_DENIED'
  | 'A2M_TRANSFER_DENIED'
  | 'A2M_FORBIDDEN'
  | 'A2M_UNAVAILABLE';

export interface OrderIntent {
  intent_id: string;
  venue: 'okx';
  category: OkxCategory;
  tool_name: string;
  instrument: string;
  side?: 'buy' | 'sell';
  qty?: number;
  notional_usd?: number;
  order_type: 'limit' | 'market' | 'algo' | 'leverage' | 'bot' | 'transfer' | 'admin' | 'cancel';
  limit_price?: number;
  stop_price?: number;
  reduce_only?: boolean;
  leverage?: number;
  margin_mode?: 'cross' | 'isolated' | 'cash';
  client_order_id?: string;
  raw_args: Record<string, unknown>;
}

export interface PositionSnapshot {
  instrument: string;
  side: 'long' | 'short' | 'net';
  qty: number;
  notional_usd: number;
  leverage?: number;
}

export interface OpenOrderSnapshot {
  order_id: string;
  instrument: string;
  side: 'buy' | 'sell';
  remaining_qty: number;
  price?: number;
  notional_usd: number;
  reduce_only?: boolean;
}

export interface AccountSnapshot {
  captured_at: string;
  reference_price?: number;
  contract_multiplier?: number;
  equity_usd?: number;
  available_margin_usd?: number;
  positions: PositionSnapshot[];
  open_orders: OpenOrderSnapshot[];
  source: 'downstream_mcp' | 'fallback';
}

export interface Decision {
  schema_version: 2;
  key_id: string;
  decision_id: string;
  intent_id: string;
  verdict: Verdict;
  enforcement: EnforcementMode;
  mandate_id: string;
  venue: 'okx';
  tool_name: string;
  category: OkxCategory;
  instrument: string;
  side?: 'buy' | 'sell';
  qty?: number;
  estimated_notional_usd: number;
  reference_price?: number;
  leverage?: number;
  client_order_id?: string;
  account_key?: { venue: string; environment: string; account_ref: string };
  reservation_id?: string;
  approval_id?: string;
  code?: A2MErrorCode | string;
  message?: string;
  rule_checks: Array<{
    rule: string;
    passed: boolean;
    detail: string;
  }>;
  issued_at: string;
  expires_at: string;
}

export interface SignedDecision {
  decision: Decision;
  signature: string;
  public_key: string;
}

export interface VenueReceipt {
  forwarded: boolean;
  ok: boolean;
  venue_order_id?: string;
  summary?: string;
  error?: string;
  executed_at?: string;
}

export interface AuditEntry {
  seq: number;
  timestamp: string;
  prev_hash: string;
  entry_hash: string;
  intent: OrderIntent;
  snapshot_summary: {
    captured_at: string;
    reference_price?: number;
    open_order_count: number;
    position_notional_usd: number;
    source: string;
  };
  signed_decision: SignedDecision;
  server_signed_decision?: ProtocolSignedDecision;
  venue_receipt?: VenueReceipt;
}
