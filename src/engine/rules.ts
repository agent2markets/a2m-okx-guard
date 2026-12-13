import fs from 'node:fs';
import type { MandateConfig } from '../config/mandate-schema.js';
import { matchInstrumentPattern } from '../config/mandate-schema.js';
import type { ToolClassification } from '../proxy/tool-classifier.js';
import type { A2MErrorCode, AccountSnapshot, OrderIntent } from './types.js';

export interface RuleCheckResult {
  rule: string;
  passed: boolean;
  detail: string;
  code?: A2MErrorCode;
}

export interface DeterministicEvalResult {
  passed: boolean;
  needsApproval: boolean;
  estimatedNotionalUsd: number;
  failedCode?: A2MErrorCode;
  failedMessage?: string;
  checks: RuleCheckResult[];
}

export function estimateIntentNotionalUsd(intent: OrderIntent, snapshot: AccountSnapshot): number | undefined {
  if (intent.notional_usd !== undefined && Number.isFinite(intent.notional_usd)) {
    return Math.abs(intent.notional_usd);
  }
  if (intent.qty === undefined || !Number.isFinite(intent.qty)) {
    return undefined;
  }
  const mult = snapshot.contract_multiplier ?? 1;
  const price = intent.limit_price ?? snapshot.reference_price;
  if (price === undefined || !Number.isFinite(price) || price <= 0) {
    return undefined;
  }
  return Math.abs(intent.qty * mult * price);
}

/**
 * Evaluates all stateless + live-snapshot deterministic pre-trade rules (excluding atomic
 * daily/rate ledger reservation which runs right after).
 */
export function evaluateDeterministicRules(params: {
  mandate: MandateConfig;
  classification: ToolClassification;
  intent: OrderIntent;
  snapshot: AccountSnapshot;
}): DeterministicEvalResult {
  const { mandate, classification, intent, snapshot } = params;
  const checks: RuleCheckResult[] = [];

  const fail = (
    rule: string,
    code: A2MErrorCode,
    detail: string,
    estimated = 0
  ): DeterministicEvalResult => {
    checks.push({ rule, passed: false, detail, code });
    return {
      passed: false,
      needsApproval: false,
      estimatedNotionalUsd: estimated,
      failedCode: code,
      failedMessage: detail,
      checks,
    };
  };

  // 1. Kill switch check
  if (fs.existsSync(mandate.audit.kill_switch_path)) {
    return fail('kill_switch', 'A2M_KILL_HALT', `Kill switch is active at ${mandate.audit.kill_switch_path}`);
  }
  checks.push({ rule: 'kill_switch', passed: true, detail: 'inactive' });

  // 2. Fail-closed on unknown mutating tools
  if (classification.action === 'UNKNOWN_MUTATING') {
    return fail(
      'known_tool',
      'A2M_UNSUPPORTED_PRODUCT',
      `Tool "${classification.toolName}" is not in read-only allowlist or mapped write rules (fail-closed)`
    );
  }

  // 3. Transfer & admin controls
  if (classification.action === 'WRITE_TRANSFER' && !mandate.limits.allow_transfers) {
    return fail('transfer_policy', 'A2M_TRANSFER_DENIED', 'Fund transfers are disabled by mandate');
  }
  if (classification.action === 'WRITE_ADMIN' && !mandate.limits.allow_position_mode_change) {
    return fail(
      'admin_policy',
      'A2M_FORBIDDEN',
      `Administrative action "${classification.toolName}" is disabled by mandate`
    );
  }

  // 4. Category deny-list (e.g. option, earn, grid, dca)
  if (
    classification.action !== 'WRITE_CANCEL' &&
    mandate.instruments.deny_categories.includes(classification.category as never)
  ) {
    return fail(
      'category_policy',
      'A2M_UNSUPPORTED_PRODUCT',
      `Instrument category "${classification.category}" is denied by mandate`
    );
  }
  checks.push({ rule: 'category_policy', passed: true, detail: `category=${classification.category}` });

  // 5. Cancellations (always safe to allow when mandate permits)
  if (classification.action === 'WRITE_CANCEL') {
    if (!mandate.limits.allow_cancellations) {
      return fail('cancel_policy', 'A2M_FORBIDDEN', 'Order cancellation is disabled by mandate');
    }
    checks.push({ rule: 'cancel_policy', passed: true, detail: 'cancellation permitted' });
    return { passed: true, needsApproval: false, estimatedNotionalUsd: 0, checks };
  }

  // 6. Symbol allow/deny list
  if (intent.instrument !== 'UNKNOWN') {
    const denied = mandate.instruments.deny.some((p) => matchInstrumentPattern(intent.instrument, p));
    const allowed = mandate.instruments.allow.some((p) => matchInstrumentPattern(intent.instrument, p));
    if (denied || !allowed) {
      return fail(
        'symbol_policy',
        'A2M_INSTRUMENT',
        `Instrument "${intent.instrument}" is not permitted by mandate allow/deny rules`
      );
    }
    checks.push({ rule: 'symbol_policy', passed: true, detail: `instrument=${intent.instrument}` });
  }

  // 7. Leverage hard cap (catches both swap_set_leverage and inline leverage)
  if (intent.leverage !== undefined) {
    if (intent.leverage <= 0 || intent.leverage > mandate.limits.max_leverage) {
      return fail(
        'max_leverage',
        'A2M_LEVERAGE',
        `Requested leverage ${intent.leverage}x exceeds mandate cap ${mandate.limits.max_leverage}x`
      );
    }
    checks.push({
      rule: 'max_leverage',
      passed: true,
      detail: `${intent.leverage}x <= ${mandate.limits.max_leverage}x`,
    });
  }
  if (classification.action === 'WRITE_LEVERAGE') {
    if (intent.leverage === undefined) {
      return fail('max_leverage', 'A2M_INVALID_INTENT', 'Missing numeric leverage parameter');
    }
    return { passed: true, needsApproval: false, estimatedNotionalUsd: 0, checks };
  }

  // 8. Market order policy
  if (intent.order_type === 'market' && !mandate.limits.allow_market_orders) {
    return fail('order_type', 'A2M_ORDER_TYPE', 'Market orders are disabled by mandate');
  }

  // 9. Notional estimation (fail-closed if price cannot be determined)
  const estNotional = estimateIntentNotionalUsd(intent, snapshot);
  if (estNotional === undefined || estNotional <= 0) {
    return fail(
      'notional_estimation',
      'A2M_STALE_PRICE',
      `Cannot determine USD notional for ${intent.instrument} (qty=${intent.qty ?? 'missing'}, ref_price=${snapshot.reference_price ?? 'missing'})`
    );
  }

  // 10. Single-order notional cap
  if (estNotional > mandate.limits.max_order_notional_usd + 1e-9) {
    return fail(
      'max_order_notional',
      'A2M_FAT_FINGER_NOTIONAL',
      `Order notional $${estNotional.toFixed(2)} exceeds max_order_notional_usd $${mandate.limits.max_order_notional_usd.toFixed(2)}`,
      estNotional
    );
  }
  checks.push({
    rule: 'max_order_notional',
    passed: true,
    detail: `$${estNotional.toFixed(2)} <= $${mandate.limits.max_order_notional_usd.toFixed(2)}`,
  });

  // 11. Price collar check (limit orders vs live reference/mark price — fail-closed if reference missing)
  if (intent.limit_price !== undefined && mandate.limits.price_collar_bps > 0) {
    if (snapshot.reference_price === undefined || snapshot.reference_price <= 0) {
      return fail(
        'price_collar',
        'A2M_STALE_PRICE',
        `Cannot verify ${mandate.limits.price_collar_bps} bps price collar for ${intent.instrument}: live reference price unavailable (fail-closed)`,
        estNotional
      );
    }
    const deviationBps =
      (Math.abs(intent.limit_price - snapshot.reference_price) / snapshot.reference_price) * 10_000;
    if (deviationBps > mandate.limits.price_collar_bps) {
      return fail(
        'price_collar',
        'A2M_PRICE_COLLAR',
        `Limit price ${intent.limit_price} deviates ${deviationBps.toFixed(1)} bps from reference ${snapshot.reference_price} (max ${mandate.limits.price_collar_bps} bps)`,
        estNotional
      );
    }
    checks.push({
      rule: 'price_collar',
      passed: true,
      detail: `${deviationBps.toFixed(1)} bps <= ${mandate.limits.price_collar_bps} bps`,
    });
  }

  // 12. Reduce-only sanity check against live position
  const sameInstPositions = snapshot.positions.filter(
    (p) => p.instrument.toUpperCase() === intent.instrument.toUpperCase()
  );
  const currentPosNotional = sameInstPositions.reduce((acc, p) => acc + Math.abs(p.notional_usd), 0);

  if (intent.reduce_only) {
    if (currentPosNotional <= 0) {
      return fail(
        'reduce_only',
        'A2M_REDUCE_ONLY',
        `reduce_only order requested for ${intent.instrument} with no open position`,
        estNotional
      );
    }
    checks.push({ rule: 'reduce_only', passed: true, detail: `reduces existing $${currentPosNotional.toFixed(2)} position` });
  } else {
    // 13. Live open-orders count cap
    if (snapshot.open_orders.length >= mandate.limits.max_open_orders) {
      return fail(
        'max_open_orders',
        'A2M_MAX_OPEN',
        `Live open orders (${snapshot.open_orders.length}) already at or above mandate limit (${mandate.limits.max_open_orders})`,
        estNotional
      );
    }
    checks.push({
      rule: 'max_open_orders',
      passed: true,
      detail: `${snapshot.open_orders.length} < ${mandate.limits.max_open_orders}`,
    });

    // 14. Stateful position exposure cap: existing position + resting open orders + this order
    const restingOpenNotional = snapshot.open_orders
      .filter((o) => o.instrument.toUpperCase() === intent.instrument.toUpperCase() && !o.reduce_only)
      .reduce((acc, o) => acc + Math.abs(o.notional_usd), 0);

    const projectedNotional = currentPosNotional + restingOpenNotional + estNotional;
    if (projectedNotional > mandate.limits.max_position_notional_usd + 1e-9) {
      return fail(
        'max_position_notional',
        'A2M_POSITION_LIMIT',
        `Projected exposure for ${intent.instrument} is $${projectedNotional.toFixed(2)} (position $${currentPosNotional.toFixed(2)} + open orders $${restingOpenNotional.toFixed(2)} + order $${estNotional.toFixed(2)}) > cap $${mandate.limits.max_position_notional_usd.toFixed(2)}`,
        estNotional
      );
    }
    checks.push({
      rule: 'max_position_notional',
      passed: true,
      detail: `$${projectedNotional.toFixed(2)} <= $${mandate.limits.max_position_notional_usd.toFixed(2)}`,
    });
  }

  // 15. Human approval gate check
  const needsApproval =
    mandate.approvals.require_human_above_usd !== undefined &&
    estNotional > mandate.approvals.require_human_above_usd;

  return {
    passed: true,
    needsApproval,
    estimatedNotionalUsd: estNotional,
    checks,
  };
}
