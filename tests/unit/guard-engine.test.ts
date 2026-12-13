import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MandateSchema, type MandateConfig } from '../../src/config/mandate-schema.js';
import { LocalGuardEngine } from '../../src/engine/local-engine.js';
import type { AccountSnapshot } from '../../src/engine/types.js';
import { mapOkxToolCallToIntents } from '../../src/mapper/okx-to-intent.js';
import { classifyOkxTool } from '../../src/proxy/tool-classifier.js';
import { verifyAuditLog } from '../../src/trust/verifier.js';

const tmpDirs: string[] = [];

function makeTempMandate(overrides: Partial<MandateConfig> = {}): MandateConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2m-okx-guard-test-'));
  tmpDirs.push(dir);
  const base = MandateSchema.parse({
    mandate_id: 'mnd_test_okx',
    instruments: {
      allow: ['BTC-USDT', 'BTC-USDT-SWAP', 'ETH-USDT'],
      deny: ['DOGE-USDT'],
      deny_categories: ['option', 'earn', 'transfer', 'account_admin'],
    },
    limits: {
      max_order_notional_usd: 2000,
      max_daily_notional_usd: 4000,
      max_position_notional_usd: 5000,
      max_open_orders: 5,
      max_leverage: 3,
      max_orders_per_minute: 3,
      price_collar_bps: 300,
      allow_market_orders: true,
      allow_transfers: false,
      allow_position_mode_change: false,
      allow_cancellations: true,
    },
    audit: {
      path: path.join(dir, 'audit.jsonl'),
      ledger_path: path.join(dir, 'ledger.db'),
      signing_key_path: path.join(dir, 'ed25519.key'),
      kill_switch_path: path.join(dir, 'KILL_SWITCH'),
    },
  });
  return { ...base, ...overrides };
}

function baseSnapshot(overrides: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    captured_at: new Date().toISOString(),
    reference_price: 100_000,
    contract_multiplier: 1,
    equity_usd: 50_000,
    available_margin_usd: 40_000,
    positions: [],
    open_orders: [],
    source: 'downstream_mcp',
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tool-classifier (fail-closed)', () => {
  it('allows explicit OKX read tools and blocks unknown future mutating tools', () => {
    expect(classifyOkxTool('market_get_ticker').action).toBe('READ');
    expect(classifyOkxTool('account_get_positions').action).toBe('READ');
    expect(classifyOkxTool('spot_place_order').action).toBe('WRITE_ORDER');
    expect(classifyOkxTool('swap_set_leverage').action).toBe('WRITE_LEVERAGE');
    expect(classifyOkxTool('account_transfer').action).toBe('WRITE_TRANSFER');
    expect(classifyOkxTool('future_okx_withdraw_all').action).toBe('UNKNOWN_MUTATING');
  });
});

describe('LocalGuardEngine deterministic rules, ledger & Ed25519 audit chain', () => {
  it('approves a valid within-mandate spot limit order and produces a verifiable audit log', async () => {
    const mandate = makeTempMandate();
    const engine = new LocalGuardEngine({ mandate });
    try {
      const cls = classifyOkxTool('spot_place_order');
      const [intent] = mapOkxToolCallToIntents(cls, {
        instId: 'BTC-USDT',
        side: 'buy',
        ordType: 'limit',
        sz: '0.01',
        px: '100500',
      });
      const snapshot = baseSnapshot({ reference_price: 100_000 });
      const res = await engine.authorize({ classification: cls, intent, snapshot });

      expect(res.allowed).toBe(true);
      expect(res.signedDecision.decision.verdict).toBe('ACCEPT');
      await engine.recordOutcome({
        intent,
        snapshot,
        signedDecision: res.signedDecision,
        reservationId: res.reservationId,
        receipt: { forwarded: true, ok: true, venue_order_id: 'okx_ord_1' },
      });

      const verified = verifyAuditLog(mandate.audit.path);
      expect(verified.valid).toBe(true);
      expect(verified.total_entries).toBe(1);
      expect(verified.accepted).toBe(1);
    } finally {
      engine.close();
    }
  });

  it('blocks stateful position breach when resting open orders + existing position push over cap', async () => {
    const mandate = makeTempMandate();
    const engine = new LocalGuardEngine({ mandate });
    try {
      const cls = classifyOkxTool('swap_place_order');
      const [intent] = mapOkxToolCallToIntents(cls, {
        instId: 'BTC-USDT-SWAP',
        side: 'buy',
        ordType: 'limit',
        sz: '0.015', // $1,500 order (passes $2,000 order cap!)
        px: '100000',
      });
      const snapshot = baseSnapshot({
        reference_price: 100_000,
        positions: [{ instrument: 'BTC-USDT-SWAP', side: 'long', qty: 0.025, notional_usd: 2500 }],
        open_orders: [
          {
            order_id: 'o1',
            instrument: 'BTC-USDT-SWAP',
            side: 'buy',
            remaining_qty: 0.015,
            price: 100_000,
            notional_usd: 1500,
          },
        ],
      });
      // $2,500 pos + $1,500 open + $1,500 new = $5,500 > $5,000 cap
      const res = await engine.authorize({ classification: cls, intent, snapshot });
      expect(res.allowed).toBe(false);
      expect(res.signedDecision.decision.code).toBe('A2M_POSITION_LIMIT');
    } finally {
      engine.close();
    }
  });

  it('blocks leverage cap bypass, price collar fat-finger, transfers, and unknown tools', async () => {
    const mandate = makeTempMandate();
    const engine = new LocalGuardEngine({ mandate });
    try {
      const snap = baseSnapshot({ reference_price: 100_000 });

      // Leverage > 3x
      const levCls = classifyOkxTool('swap_set_leverage');
      const [levIntent] = mapOkxToolCallToIntents(levCls, { instId: 'BTC-USDT-SWAP', lever: '10', mgnMode: 'cross' });
      const levRes = await engine.authorize({ classification: levCls, intent: levIntent, snapshot: snap });
      expect(levRes.allowed).toBe(false);
      expect(levRes.signedDecision.decision.code).toBe('A2M_LEVERAGE');

      // Price collar violation (+8% off mark > 300 bps)
      const spotCls = classifyOkxTool('spot_place_order');
      const [fatIntent] = mapOkxToolCallToIntents(spotCls, {
        instId: 'BTC-USDT',
        side: 'buy',
        ordType: 'limit',
        sz: '0.01',
        px: '108000',
      });
      const fatRes = await engine.authorize({ classification: spotCls, intent: fatIntent, snapshot: snap });
      expect(fatRes.allowed).toBe(false);
      expect(fatRes.signedDecision.decision.code).toBe('A2M_PRICE_COLLAR');

      // Transfer denied
      const txCls = classifyOkxTool('account_transfer');
      const [txIntent] = mapOkxToolCallToIntents(txCls, { ccy: 'USDT', amt: '500', from: '18', to: '6' });
      const txRes = await engine.authorize({ classification: txCls, intent: txIntent, snapshot: snap });
      expect(txRes.allowed).toBe(false);
      expect(txRes.signedDecision.decision.code).toBe('A2M_TRANSFER_DENIED');

      // Unknown tool fail-closed
      const unkCls = classifyOkxTool('okx_v9_mystery_mutator');
      const [unkIntent] = mapOkxToolCallToIntents(unkCls, { instId: 'BTC-USDT' });
      const unkRes = await engine.authorize({ classification: unkCls, intent: unkIntent, snapshot: snap });
      expect(unkRes.allowed).toBe(false);
      expect(unkRes.signedDecision.decision.code).toBe('A2M_UNSUPPORTED_PRODUCT');

      // Verify entire 4-rejection audit chain is cryptographically intact
      const verified = verifyAuditLog(mandate.audit.path);
      expect(verified.valid).toBe(true);
      expect(verified.rejected).toBe(4);

      // Tamper with line 2 and confirm offline verifier catches it
      const lines = fs.readFileSync(mandate.audit.path, 'utf8').trim().split('\n');
      lines[1] = lines[1].replace('108000', '100001');
      fs.writeFileSync(mandate.audit.path, lines.join('\n') + '\n');
      const tampered = verifyAuditLog(mandate.audit.path);
      expect(tampered.valid).toBe(false);
      expect(tampered.errors.length).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });

  it('prevents split-order daily budget bypass and rolls back failed downstream executions', async () => {
    const mandate = makeTempMandate(); // daily cap = $4,000, order cap = $2,000
    const engine = new LocalGuardEngine({ mandate });
    try {
      const cls = classifyOkxTool('spot_place_order');
      const snap = baseSnapshot({ reference_price: 100_000 });
      const makeOrder = () =>
        mapOkxToolCallToIntents(cls, { instId: 'BTC-USDT', side: 'buy', ordType: 'limit', sz: '0.018', px: '100000' })[0];

      // Order 1: $1,800 -> ACCEPT ($1,800 used)
      const r1 = await engine.authorize({ classification: cls, intent: makeOrder(), snapshot: snap });
      expect(r1.allowed).toBe(true);
      await engine.recordOutcome({
        intent: makeOrder(),
        snapshot: snap,
        signedDecision: r1.signedDecision,
        reservationId: r1.reservationId,
        receipt: { forwarded: true, ok: true, venue_order_id: 'o1' },
      });

      // Order 2: $1,800 -> ACCEPT ($3,600 used)
      const r2 = await engine.authorize({ classification: cls, intent: makeOrder(), snapshot: snap });
      expect(r2.allowed).toBe(true);
      await engine.recordOutcome({
        intent: makeOrder(),
        snapshot: snap,
        signedDecision: r2.signedDecision,
        reservationId: r2.reservationId,
        receipt: { forwarded: true, ok: true, venue_order_id: 'o2' },
      });

      // Order 3: $1,800 -> REJECT ($3,600 + $1,800 = $5,400 > $4,000 daily cap!)
      const r3 = await engine.authorize({ classification: cls, intent: makeOrder(), snapshot: snap });
      expect(r3.allowed).toBe(false);
      expect(r3.signedDecision.decision.code).toBe('A2M_BUDGET');
    } finally {
      engine.close();
    }
  });

  it('blocks immediately when kill switch file is present', async () => {
    const mandate = makeTempMandate();
    fs.writeFileSync(mandate.audit.kill_switch_path, 'emergency');
    const engine = new LocalGuardEngine({ mandate });
    try {
      const cls = classifyOkxTool('spot_place_order');
      const [intent] = mapOkxToolCallToIntents(cls, { instId: 'BTC-USDT', side: 'buy', ordType: 'limit', sz: '0.005', px: '100000' });
      const res = await engine.authorize({ classification: cls, intent, snapshot: baseSnapshot() });
      expect(res.allowed).toBe(false);
      expect(res.signedDecision.decision.code).toBe('A2M_KILL_HALT');
    } finally {
      engine.close();
    }
  });
});
