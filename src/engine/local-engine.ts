import crypto from 'node:crypto';
import { requestHumanApproval } from '../approval/manager.js';
import type { MandateConfig } from '../config/mandate-schema.js';
import type { ToolClassification } from '../proxy/tool-classifier.js';
import { AuditLog } from '../trust/audit-log.js';
import { Ed25519Signer } from '../trust/signer.js';
import { evaluateDeterministicRules } from './rules.js';
import { SqliteBudgetLedger } from './sqlite-ledger.js';
import type { AccountSnapshot, Decision, OrderIntent, SignedDecision, VenueReceipt } from './types.js';

export interface AuthorizationResult {
  allowed: boolean;
  signedDecision: SignedDecision;
  reservationId?: string;
}

export interface GuardEngine {
  authorize(params: {
    classification: ToolClassification;
    intent: OrderIntent;
    snapshot: AccountSnapshot;
  }): Promise<AuthorizationResult>;
  recordOutcome(params: {
    intent: OrderIntent;
    snapshot: AccountSnapshot;
    signedDecision: SignedDecision;
    reservationId?: string;
    receipt: VenueReceipt;
  }): Promise<void>;
  close(): void;
}

export class LocalGuardEngine implements GuardEngine {
  private readonly mandate: MandateConfig;
  private readonly ledger: SqliteBudgetLedger;
  private readonly signer: Ed25519Signer;
  private readonly auditLog: AuditLog;

  constructor(params: {
    mandate: MandateConfig;
    ledger?: SqliteBudgetLedger;
    signer?: Ed25519Signer;
    auditLog?: AuditLog;
  }) {
    this.mandate = params.mandate;
    this.ledger = params.ledger ?? new SqliteBudgetLedger(params.mandate.audit.ledger_path);
    this.signer = params.signer ?? Ed25519Signer.loadOrCreate(params.mandate.audit.signing_key_path);
    this.auditLog = params.auditLog ?? new AuditLog(params.mandate.audit.path);
  }

  private buildDecisionBase(
    intent: OrderIntent,
    snapshot: AccountSnapshot,
    estimatedNotionalUsd: number
  ): Omit<Decision, 'key_id' | 'verdict' | 'rule_checks'> {
    const now = new Date();
    const expires = new Date(now.getTime() + 60_000);
    return {
      schema_version: 2,
      decision_id: `dec_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      intent_id: intent.intent_id,
      enforcement: 'client_hook',
      mandate_id: this.mandate.mandate_id,
      venue: 'okx',
      tool_name: intent.tool_name,
      category: intent.category,
      instrument: intent.instrument,
      side: intent.side,
      qty: intent.qty,
      estimated_notional_usd: estimatedNotionalUsd,
      reference_price: snapshot.reference_price,
      leverage: intent.leverage,
      client_order_id: intent.client_order_id,
      issued_at: now.toISOString(),
      expires_at: expires.toISOString(),
    };
  }

  private snapshotSummary(snapshot: AccountSnapshot) {
    const posTotal = snapshot.positions.reduce((acc, p) => acc + Math.abs(p.notional_usd), 0);
    return {
      captured_at: snapshot.captured_at,
      reference_price: snapshot.reference_price,
      open_order_count: snapshot.open_orders.length,
      position_notional_usd: posTotal,
      source: snapshot.source,
    };
  }

  async authorize(params: {
    classification: ToolClassification;
    intent: OrderIntent;
    snapshot: AccountSnapshot;
  }): Promise<AuthorizationResult> {
    const { classification, intent, snapshot } = params;
    const evalRes = evaluateDeterministicRules({
      mandate: this.mandate,
      classification,
      intent,
      snapshot,
    });

    const base = this.buildDecisionBase(intent, snapshot, evalRes.estimatedNotionalUsd);
    const checks = evalRes.checks.map((c) => ({ rule: c.rule, passed: c.passed, detail: c.detail }));

    if (!evalRes.passed) {
      const signedDecision = this.signer.signDecision({
        ...base,
        verdict: 'REJECT',
        code: evalRes.failedCode,
        message: evalRes.failedMessage,
        rule_checks: checks,
      });
      this.auditLog.append({
        intent,
        snapshot_summary: this.snapshotSummary(snapshot),
        signed_decision: signedDecision,
        venue_receipt: { forwarded: false, ok: false, error: evalRes.failedMessage },
      });
      return { allowed: false, signedDecision };
    }

    // Reserve daily budget & rate window atomically in SQLite for notional-bearing orders
    let reservationId: string | undefined;
    if (evalRes.estimatedNotionalUsd > 0) {
      const res = this.ledger.reserve({
        mandateId: this.mandate.mandate_id,
        instrument: intent.instrument,
        notionalUsd: evalRes.estimatedNotionalUsd,
        maxDailyNotionalUsd: this.mandate.limits.max_daily_notional_usd,
        maxOrdersPerMinute: this.mandate.limits.max_orders_per_minute,
      });
      if (!res.ok) {
        checks.push({
          rule: res.code === 'A2M_RATE_LIMIT' ? 'rate_limit' : 'max_daily_notional',
          passed: false,
          detail: res.reason ?? 'budget reservation rejected',
        });
        const signedDecision = this.signer.signDecision({
          ...base,
          verdict: 'REJECT',
          code: res.code,
          message: res.reason,
          rule_checks: checks,
        });
        this.auditLog.append({
          intent,
          snapshot_summary: this.snapshotSummary(snapshot),
          signed_decision: signedDecision,
          venue_receipt: { forwarded: false, ok: false, error: res.reason },
        });
        return { allowed: false, signedDecision };
      }
      reservationId = res.reservationId;
      checks.push({
        rule: 'atomic_budget_ledger',
        passed: true,
        detail: `reserved=${reservationId}, daily_used=$${res.usedDailyNotionalUsd.toFixed(2)}, rpm=${res.recentOrdersLastMinute}`,
      });
    }

    // Optional human-in-the-loop approval gate
    if (evalRes.needsApproval) {
      const pendingDecision = this.signer.signDecision({
        ...base,
        verdict: 'PENDING_APPROVAL',
        reservation_id: reservationId,
        code: 'A2M_PENDING_APPROVAL',
        message: `Order $${evalRes.estimatedNotionalUsd.toFixed(2)} exceeds require_human_above_usd`,
        rule_checks: checks,
      });
      const outcome = await requestHumanApproval({
        mandate: this.mandate,
        intent,
        decision: pendingDecision.decision,
      });
      if (!outcome.approved) {
        if (reservationId) this.ledger.rollback(reservationId);
        checks.push({ rule: 'human_approval', passed: false, detail: outcome.reason });
        const rejected = this.signer.signDecision({
          ...base,
          verdict: 'REJECT',
          code: 'A2M_APPROVAL_DENIED',
          message: outcome.reason,
          rule_checks: checks,
        });
        this.auditLog.append({
          intent,
          snapshot_summary: this.snapshotSummary(snapshot),
          signed_decision: rejected,
          venue_receipt: { forwarded: false, ok: false, error: outcome.reason },
        });
        return { allowed: false, signedDecision: rejected };
      }
      checks.push({ rule: 'human_approval', passed: true, detail: outcome.reason });
    }

    const signedDecision = this.signer.signDecision({
      ...base,
      verdict: 'ACCEPT',
      reservation_id: reservationId,
      message: 'Approved by @a2m-protocol/okx-guard standalone engine',
      rule_checks: checks,
    });

    return { allowed: true, signedDecision, reservationId };
  }

  async recordOutcome(params: {
    intent: OrderIntent;
    snapshot: AccountSnapshot;
    signedDecision: SignedDecision;
    reservationId?: string;
    receipt: VenueReceipt;
  }): Promise<void> {
    if (params.reservationId) {
      if (params.receipt.ok) {
        this.ledger.commit(params.reservationId);
      } else {
        this.ledger.rollback(params.reservationId);
      }
    }
    this.auditLog.append({
      intent: params.intent,
      snapshot_summary: this.snapshotSummary(params.snapshot),
      signed_decision: params.signedDecision,
      venue_receipt: params.receipt,
    });
  }

  close(): void {
    this.ledger.close();
  }
}
