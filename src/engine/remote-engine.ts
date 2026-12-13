import crypto from 'node:crypto';
import { BearerTokenProvider } from '../auth/oauth.js';
import type { MandateConfig } from '../config/mandate-schema.js';
import type { ToolClassification } from '../proxy/tool-classifier.js';
import { AuditLog } from '../trust/audit-log.js';
import { Ed25519Signer } from '../trust/signer.js';
import type { AuthorizationResult, GuardEngine } from './local-engine.js';
import type { AccountSnapshot, Decision, OrderIntent, SignedDecision, VenueReceipt } from './types.js';

interface ControlPlaneAuthorizeResponse {
  status: string;
  approval_id?: string;
  decision_id?: string;
  decision?: {
    decision: Record<string, unknown>;
    signature: string;
    public_key?: string;
  };
  error?: { code?: string; message?: string };
}

/**
 * Primary A2M Service Engine (`control_plane` mode):
 * Delegates pre-trade authorization directly to A2M Core (`a2m-finn-fairx`: POST /v2/finn/authorize)
 * using a fresh client-observed account/market snapshot so OKX API credentials NEVER leave the local
 * machine. Reconciles execution outcomes back to POST /v2/finn/execution-reports.
 * Strictly fail-closed if the A2M service is unreachable or rejects.
 */
export class RemoteGuardEngine implements GuardEngine {
  private readonly mandate: MandateConfig;
  private readonly signer: Ed25519Signer;
  private readonly auditLog: AuditLog;
  private readonly tokenProvider: BearerTokenProvider;
  private readonly fetchImpl: typeof fetch;

  constructor(params: {
    mandate: MandateConfig;
    signer?: Ed25519Signer;
    auditLog?: AuditLog;
    tokenProvider?: BearerTokenProvider;
    fetchImpl?: typeof fetch;
  }) {
    if (!params.mandate.control_plane) {
      throw new Error('RemoteGuardEngine requires mandate.control_plane configuration (endpoint)');
    }
    this.mandate = params.mandate;
    this.signer = params.signer ?? Ed25519Signer.loadOrCreate(params.mandate.audit.signing_key_path);
    this.auditLog = params.auditLog ?? new AuditLog(params.mandate.audit.path);
    this.fetchImpl = params.fetchImpl ?? fetch;
    this.tokenProvider =
      params.tokenProvider ??
      new BearerTokenProvider({
        staticToken: params.mandate.control_plane.agent_token,
        credentialsPath: params.mandate.control_plane.credentials_path,
        fetchImpl: this.fetchImpl,
      });
  }

  private async authedFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const attempt = async (forceRefresh: boolean): Promise<Response> => {
      const token = await this.tokenProvider.getToken(forceRefresh);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await this.fetchImpl(url, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            authorization: `Bearer ${token}`,
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    const first = await attempt(false);
    if (first.status === 401 && this.tokenProvider.canRefresh()) {
      return await attempt(true);
    }
    return first;
  }

  private async pollPendingDecision(
    baseUrl: string,
    decisionId: string,
    timeoutMs: number
  ): Promise<ControlPlaneAuthorizeResponse | null> {
    const deadline = Date.now() + this.mandate.approvals.timeout_seconds * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const res = await this.authedFetch(
        `${baseUrl}/v2/finn/decisions/${encodeURIComponent(decisionId)}`,
        { method: 'GET', headers: { accept: 'application/json' } },
        timeoutMs
      );
      if (!res.ok) continue;
      const polled = (await res.json()) as ControlPlaneAuthorizeResponse;
      const verdict = String(polled.decision?.decision?.verdict ?? polled.status ?? '');
      if (verdict !== 'PENDING_APPROVAL') return polled;
    }
    return null;
  }

  private snapshotSummary(snapshot: AccountSnapshot) {
    return {
      captured_at: snapshot.captured_at,
      reference_price: snapshot.reference_price,
      open_order_count: snapshot.open_orders.length,
      position_notional_usd: snapshot.positions.reduce((a, p) => a + Math.abs(p.notional_usd), 0),
      source: snapshot.source,
    };
  }

  private localDecision(
    intent: OrderIntent,
    snapshot: AccountSnapshot,
    verdict: 'ACCEPT' | 'REJECT',
    code: string | undefined,
    message: string,
    rule: string
  ): AuthorizationResult {
    const now = new Date();
    const signedDecision = this.signer.signDecision({
      schema_version: 2,
      decision_id: `dec_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      intent_id: intent.intent_id,
      verdict,
      enforcement: 'client_hook',
      mandate_id: this.mandate.mandate_id,
      venue: 'okx',
      tool_name: intent.tool_name,
      category: intent.category,
      instrument: intent.instrument,
      side: intent.side,
      qty: intent.qty,
      estimated_notional_usd: intent.notional_usd ?? 0,
      reference_price: snapshot.reference_price,
      leverage: intent.leverage,
      client_order_id: intent.client_order_id,
      code,
      message,
      rule_checks: [{ rule, passed: verdict === 'ACCEPT', detail: message }],
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 60_000).toISOString(),
    });
    if (verdict === 'REJECT') {
      this.auditLog.append({
        intent,
        snapshot_summary: this.snapshotSummary(snapshot),
        signed_decision: signedDecision,
        venue_receipt: { forwarded: false, ok: false, error: message },
      });
    }
    return { allowed: verdict === 'ACCEPT', signedDecision };
  }

  async authorize(params: {
    classification: ToolClassification;
    intent: OrderIntent;
    snapshot: AccountSnapshot;
  }): Promise<AuthorizationResult> {
    const { classification, intent, snapshot } = params;

    // 1. Fail-closed on unknown mutating tools, transfers, and admin actions
    if (classification.action === 'UNKNOWN_MUTATING') {
      return this.localDecision(
        intent,
        snapshot,
        'REJECT',
        'A2M_UNSUPPORTED_PRODUCT',
        `Tool "${classification.toolName}" is not in read-only allowlist or mapped write rules (fail-closed)`,
        'known_tool'
      );
    }
    if (classification.action === 'WRITE_TRANSFER' && !this.mandate.limits.allow_transfers) {
      return this.localDecision(intent, snapshot, 'REJECT', 'A2M_TRANSFER_DENIED', 'Fund transfers are disabled by mandate', 'transfer_policy');
    }
    if (classification.action === 'WRITE_ADMIN' && !this.mandate.limits.allow_position_mode_change) {
      return this.localDecision(intent, snapshot, 'REJECT', 'A2M_FORBIDDEN', `Administrative action "${classification.toolName}" is disabled`, 'admin_policy');
    }
    if (classification.action === 'WRITE_CANCEL') {
      if (!this.mandate.limits.allow_cancellations) {
        return this.localDecision(intent, snapshot, 'REJECT', 'A2M_FORBIDDEN', 'Order cancellation is disabled', 'cancel_policy');
      }
      return this.localDecision(intent, snapshot, 'ACCEPT', undefined, 'Risk-reducing order cancellation permitted', 'cancel_policy');
    }
    if (classification.action === 'WRITE_LEVERAGE') {
      if (intent.leverage === undefined || intent.leverage <= 0 || intent.leverage > this.mandate.limits.max_leverage) {
        return this.localDecision(
          intent,
          snapshot,
          'REJECT',
          'A2M_LEVERAGE',
          `Requested leverage ${intent.leverage ?? 'missing'}x exceeds cap ${this.mandate.limits.max_leverage}x`,
          'max_leverage'
        );
      }
      return this.localDecision(intent, snapshot, 'ACCEPT', undefined, `Leverage ${intent.leverage}x within cap`, 'max_leverage');
    }

    // 2. Delegate order authorization directly to A2M Core (Finn: POST /v2/finn/authorize)
    const cp = this.mandate.control_plane!;
    const baseUrl = cp.endpoint.replace(/\/+$/, '');

    const sameInstPositions = snapshot.positions.filter(
      (p) => p.instrument.toUpperCase() === intent.instrument.toUpperCase()
    );
    const signedPosQty = sameInstPositions.reduce(
      (acc, p) => acc + (p.side === 'short' ? -Math.abs(p.qty) : Math.abs(p.qty)),
      0
    );
    const sameInstOpen = snapshot.open_orders.filter(
      (o) => o.instrument.toUpperCase() === intent.instrument.toUpperCase() && !o.reduce_only
    );
    const workingBuyQty = sameInstOpen
      .filter((o) => o.side === 'buy')
      .reduce((acc, o) => acc + Math.abs(o.remaining_qty), 0);
    const workingSellQty = sameInstOpen
      .filter((o) => o.side === 'sell')
      .reduce((acc, o) => acc + Math.abs(o.remaining_qty), 0);

    const body = {
      intent: {
        intent_id: intent.intent_id,
        venue: 'okx',
        instrument: intent.instrument,
        side: intent.side,
        qty: intent.qty !== undefined ? String(intent.qty) : undefined,
        notional: intent.notional_usd !== undefined ? String(intent.notional_usd) : undefined,
        order_type: intent.order_type === 'market' ? 'market' : 'limit',
        limit_price: intent.limit_price !== undefined ? String(intent.limit_price) : undefined,
        stop_price: intent.stop_price !== undefined ? String(intent.stop_price) : undefined,
        time_in_force: 'gtc',
        reduce_only: Boolean(intent.reduce_only),
        leverage: intent.leverage !== undefined ? String(intent.leverage) : undefined,
        margin_mode: intent.margin_mode,
        venue_extensions: {
          okx_tool: intent.tool_name,
          okx_category: intent.category,
        },
      },
      external_snapshot: {
        captured_at: snapshot.captured_at,
        reference_price: snapshot.reference_price !== undefined ? String(snapshot.reference_price) : undefined,
        equity_usd: snapshot.equity_usd !== undefined ? String(snapshot.equity_usd) : undefined,
        available_margin_usd:
          snapshot.available_margin_usd !== undefined ? String(snapshot.available_margin_usd) : undefined,
        open_orders_count: snapshot.open_orders.length,
        current_position_qty: String(signedPosQty),
        working_buy_qty: String(workingBuyQty),
        working_sell_qty: String(workingSellQty),
        position_notional_usd: String(
          snapshot.positions.reduce((acc, p) => acc + Math.abs(p.notional_usd), 0)
        ),
        open_orders_notional_usd: String(
          snapshot.open_orders.reduce((acc, o) => acc + Math.abs(o.notional_usd), 0)
        ),
      },
    };

    try {
      const res = await this.authedFetch(
        `${baseUrl}/v2/finn/authorize`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        cp.timeout_ms
      );

      let data = (await res.json()) as ControlPlaneAuthorizeResponse;
      let remoteDecision = data.decision?.decision;
      let verdict = String(remoteDecision?.verdict ?? data.status ?? (res.ok ? 'ACCEPT' : 'REJECT'));

      if (res.ok && verdict === 'PENDING_APPROVAL') {
        const decisionId = String(remoteDecision?.decision_id ?? data.decision_id ?? '');
        if (decisionId) {
          const polled = await this.pollPendingDecision(baseUrl, decisionId, cp.timeout_ms);
          if (polled) {
            data = polled;
            remoteDecision = data.decision?.decision;
            verdict = String(remoteDecision?.verdict ?? data.status ?? 'REJECT');
          } else {
            return this.localDecision(
              intent,
              snapshot,
              'REJECT',
              'A2M_APPROVAL_TIMEOUT',
              `Human approval timed out after ${this.mandate.approvals.timeout_seconds}s (decision ${decisionId})`,
              'a2m_finn_service'
            );
          }
        }
      }

      if (!res.ok || (verdict !== 'ACCEPT' && verdict !== 'RESIZE' && verdict !== 'CHECK_PASS')) {
        const code = String(remoteDecision?.code ?? data.error?.code ?? 'A2M_UNAVAILABLE');
        const msg = String(remoteDecision?.message ?? data.error?.message ?? `A2M service returned HTTP ${res.status}`);
        return this.localDecision(intent, snapshot, 'REJECT', code, msg, 'a2m_finn_service');
      }

      const now = new Date();
      const acctKeyRaw = remoteDecision?.account_key as { venue: string; environment: string; account_ref: string } | undefined;
      const decision: Decision = {
        schema_version: 2,
        key_id: String(remoteDecision?.key_id ?? this.signer.keyId),
        decision_id: String(remoteDecision?.decision_id ?? `dec_${crypto.randomUUID().slice(0, 12)}`),
        intent_id: intent.intent_id,
        verdict: 'ACCEPT',
        enforcement: 'client_hook',
        mandate_id: String(remoteDecision?.mandate_id ?? this.mandate.mandate_id),
        venue: 'okx',
        tool_name: intent.tool_name,
        category: intent.category,
        instrument: intent.instrument,
        side: intent.side,
        qty: intent.qty,
        estimated_notional_usd: Number(remoteDecision?.reserved_notional ?? intent.notional_usd ?? 0),
        reference_price: snapshot.reference_price,
        leverage: intent.leverage,
        client_order_id: String(remoteDecision?.client_order_id ?? intent.client_order_id ?? ''),
        account_key: acctKeyRaw,
        reservation_id: remoteDecision?.reservation_id ? String(remoteDecision.reservation_id) : undefined,
        message: 'Approved by A2M Core Service (Finn)',
        rule_checks: [{ rule: 'a2m_finn_service', passed: true, detail: `decision_id=${remoteDecision?.decision_id}` }],
        issued_at: String(remoteDecision?.issued_at ?? now.toISOString()),
        expires_at: String(remoteDecision?.expires_at ?? new Date(now.getTime() + 60_000).toISOString()),
      };

      // Local audit log signs the normalized summary while preserving A2M server decision_id & key_id
      const signedDecision = this.signer.signDecision(decision);
      return { allowed: true, signedDecision, reservationId: decision.reservation_id };
    } catch (err) {
      return this.localDecision(
        intent,
        snapshot,
        'REJECT',
        'A2M_UNAVAILABLE',
        `A2M service unreachable (fail-closed): ${(err as Error).message}`,
        'a2m_finn_service'
      );
    }
  }

  async recordOutcome(params: {
    intent: OrderIntent;
    snapshot: AccountSnapshot;
    signedDecision: SignedDecision;
    reservationId?: string;
    receipt: VenueReceipt;
  }): Promise<void> {
    this.auditLog.append({
      intent: params.intent,
      snapshot_summary: this.snapshotSummary(params.snapshot),
      signed_decision: params.signedDecision,
      venue_receipt: params.receipt,
    });

    // Only report execution events for orders authorized by A2M Core (with server account_key)
    const acctKey = params.signedDecision.decision.account_key;
    const clOrdId = params.signedDecision.decision.client_order_id;
    if (!acctKey || !clOrdId) return;

    const cp = this.mandate.control_plane!;
    const baseUrl = cp.endpoint.replace(/\/+$/, '');

    try {
      await this.authedFetch(
        `${baseUrl}/v2/finn/execution-reports`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            event_id: `ev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
            type: params.receipt.ok ? 'order_accepted' : 'order_rejected',
            client_order_id: clOrdId,
            venue_order_id: params.receipt.venue_order_id ?? '',
            account_key: acctKey,
            state: params.receipt.ok ? 'working' : 'rejected',
            reason: params.receipt.error,
            occurred_at: new Date().toISOString(),
          }),
        },
        cp.timeout_ms
      );
    } catch {
      // Local Ed25519 audit log already captured the authoritative receipt.
    }
  }

  close(): void {
    // No persistent local DB handle
  }
}
