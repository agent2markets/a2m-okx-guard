import crypto from 'node:crypto';
import { assertClientHookDecision } from '@a2m-protocol/mcp';
import {
  A2MError,
  createClient,
  verifyDecision,
  type AccountKey,
  type Client,
  type ExecutionReport,
  type ExternalSnapshot,
  type OrderIntent as ProtocolOrderIntent,
  type PublicKey,
  type SignedDecision as ProtocolSignedDecision,
} from '@a2m-protocol/sdk';
import { BearerTokenProvider } from '../auth/oauth.js';
import type { MandateConfig } from '../config/mandate-schema.js';
import type { ToolClassification } from '../proxy/tool-classifier.js';
import { AuditLog } from '../trust/audit-log.js';
import { Ed25519Signer } from '../trust/signer.js';
import type { AuthorizationResult, GuardEngine } from './local-engine.js';
import type { AccountSnapshot, Decision, OrderIntent, SignedDecision, VenueReceipt } from './types.js';

/**
 * Primary A2M Service Engine (`control_plane` mode):
 * Delegates pre-trade authorization to any A2M-compatible control plane via `@a2m-protocol/sdk`
 * (`POST /v2/finn/authorize`, `GET /v2/finn/approvals/{id}`, `GET /v2/finn/decisions/{id}`,
 * `POST /v2/finn/execution-reports`, `GET /v2/trust/keys`) without ever uploading OKX API keys.
 * Verifies server Ed25519 signatures offline via `@a2m-protocol/core` and enforces `client_hook`
 * invariants via `@a2m-protocol/mcp` before forwarding to OKX. Strictly fail-closed.
 */
export class RemoteGuardEngine implements GuardEngine {
  private readonly mandate: MandateConfig;
  private readonly signer: Ed25519Signer;
  private readonly auditLog: AuditLog;
  private readonly tokenProvider: BearerTokenProvider;
  private readonly client: Client;
  private readonly pollIntervalMs: number;
  private readonly pendingServerDecisions = new Map<string, ProtocolSignedDecision>();
  private cachedKeys: { keys: PublicKey[]; fetchedAt: number } | null = null;

  constructor(params: {
    mandate: MandateConfig;
    signer?: Ed25519Signer;
    auditLog?: AuditLog;
    tokenProvider?: BearerTokenProvider;
    fetchImpl?: typeof fetch;
    pollIntervalMs?: number;
  }) {
    if (!params.mandate.control_plane) {
      throw new Error('RemoteGuardEngine requires mandate.control_plane configuration (endpoint)');
    }
    this.mandate = params.mandate;
    this.signer = params.signer ?? Ed25519Signer.loadOrCreate(params.mandate.audit.signing_key_path);
    this.auditLog = params.auditLog ?? new AuditLog(params.mandate.audit.path);
    this.pollIntervalMs = params.pollIntervalMs ?? 2000;

    const baseFetch = params.fetchImpl ?? fetch;
    const timeoutMs = params.mandate.control_plane.timeout_ms;
    this.tokenProvider =
      params.tokenProvider ??
      new BearerTokenProvider({
        staticToken: params.mandate.control_plane.agent_token,
        credentialsPath: params.mandate.control_plane.credentials_path,
        fetchImpl: baseFetch,
      });

    // Inject timeout + single automatic OAuth refresh retry on HTTP 401 into @a2m-protocol/sdk
    const wrappedFetch: typeof fetch = async (input, init) => {
      const doCall = async (overrideToken?: string): Promise<Response> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const headers = new Headers(init?.headers);
          if (overrideToken) {
            headers.set('authorization', `Bearer ${overrideToken}`);
          }
          return await baseFetch(input, { ...init, headers, signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
      };

      const first = await doCall();
      if (first.status === 401 && this.tokenProvider.canRefresh()) {
        const freshToken = await this.tokenProvider.getToken(true);
        return await doCall(freshToken);
      }
      return first;
    };

    this.client = createClient({
      baseUrl: params.mandate.control_plane.endpoint,
      token: () => this.tokenProvider.getToken(false),
      fetch: wrappedFetch,
    });
  }

  private async getTrustedKeys(forceRefresh = false): Promise<PublicKey[]> {
    const now = Date.now();
    if (!forceRefresh && this.cachedKeys && now - this.cachedKeys.fetchedAt < 5 * 60_000) {
      return this.cachedKeys.keys;
    }
    const keys = await this.client.keys();
    this.cachedKeys = { keys, fetchedAt: now };
    return keys;
  }

  private async verifyServerDecision(signed: ProtocolSignedDecision): Promise<boolean> {
    const keys = await this.getTrustedKeys(false);
    if (await verifyDecision(signed, keys)) return true;
    // Key rotation fallback: refresh keys once before rejecting
    const freshKeys = await this.getTrustedKeys(true);
    return await verifyDecision(signed, freshKeys);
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
    rule: string,
    serverSignedDecision?: ProtocolSignedDecision
  ): AuthorizationResult {
    const now = new Date();
    const signedDecision = this.signer.signDecision({
      schema_version: 2,
      decision_id:
        serverSignedDecision?.decision.decision_id ??
        `dec_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      intent_id: intent.intent_id,
      verdict,
      enforcement: 'client_hook',
      mandate_id: serverSignedDecision?.decision.mandate_id ?? this.mandate.mandate_id,
      venue: 'okx',
      tool_name: intent.tool_name,
      category: intent.category,
      instrument: intent.instrument,
      side: intent.side,
      qty: intent.qty,
      estimated_notional_usd: intent.notional_usd ?? 0,
      reference_price: snapshot.reference_price,
      leverage: intent.leverage,
      client_order_id: serverSignedDecision?.decision.client_order_id ?? intent.client_order_id,
      approval_id: serverSignedDecision?.decision.approval_id,
      code,
      message,
      rule_checks: [{ rule, passed: verdict === 'ACCEPT', detail: message }],
      issued_at: serverSignedDecision?.decision.issued_at ?? now.toISOString(),
      expires_at:
        serverSignedDecision?.decision.expires_at ?? new Date(now.getTime() + 60_000).toISOString(),
    });
    if (verdict === 'REJECT') {
      this.auditLog.append({
        intent,
        snapshot_summary: this.snapshotSummary(snapshot),
        signed_decision: signedDecision,
        server_signed_decision: serverSignedDecision,
        venue_receipt: { forwarded: false, ok: false, error: message },
      });
    }
    return { allowed: verdict === 'ACCEPT', signedDecision };
  }

  private async pollPendingApproval(
    approvalId: string
  ): Promise<{ decision?: ProtocolSignedDecision; terminalStatus?: string }> {
    const deadline = Date.now() + this.mandate.approvals.timeout_seconds * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      let lookup;
      try {
        lookup = await this.client.getApproval(approvalId);
      } catch {
        continue;
      }
      const status = lookup.approval.status;
      if (status === 'approved' && lookup.approval.decision_id) {
        const fetched = await this.client.getDecision(lookup.approval.decision_id);
        return { decision: fetched.decision };
      }
      if (status === 'denied' || status === 'rejected' || status === 'expired') {
        return { terminalStatus: status };
      }
      if (lookup.approval.expires_at && Date.parse(lookup.approval.expires_at) <= Date.now()) {
        return { terminalStatus: 'expired' };
      }
    }
    return { terminalStatus: 'timeout' };
  }

  async authorize(params: {
    classification: ToolClassification;
    intent: OrderIntent;
    snapshot: AccountSnapshot;
  }): Promise<AuthorizationResult> {
    const { classification, intent, snapshot } = params;

    // 1. Local fail-closed gate for non-order / unknown mutating tools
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

    // 2. Build protocol-standard OrderIntent + ExternalSnapshot and delegate via @a2m-protocol/sdk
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

    const sdkIntent: ProtocolOrderIntent = {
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
    };

    const sdkSnapshot: ExternalSnapshot = {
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
    };

    try {
      const reply = await this.client.authorize(sdkIntent, sdkSnapshot);
      let serverSigned = reply.decision;

      // 3. Cryptographically verify the server Ed25519 SignedDecision offline via @a2m-protocol/core
      if (!(await this.verifyServerDecision(serverSigned))) {
        return this.localDecision(
          intent,
          snapshot,
          'REJECT',
          'A2M_INVALID_SIGNATURE',
          `A2M control plane returned an unverifiable signature for decision ${serverSigned.decision.decision_id}`,
          'ed25519_verify',
          serverSigned
        );
      }

      // 4. Handle human approval via GET /v2/finn/approvals/{id} -> GET /v2/finn/decisions/{new_id}
      if (serverSigned.decision.verdict === 'PENDING_APPROVAL') {
        const approvalId = serverSigned.decision.approval_id;
        if (!approvalId) {
          return this.localDecision(
            intent,
            snapshot,
            'REJECT',
            'A2M_PENDING_APPROVAL',
            'Order requires human approval (no approval_id returned)',
            'human_approval',
            serverSigned
          );
        }
        const polled = await this.pollPendingApproval(approvalId);
        if (!polled.decision) {
          const code = polled.terminalStatus === 'denied' || polled.terminalStatus === 'rejected'
            ? 'A2M_APPROVAL_DENIED'
            : 'A2M_APPROVAL_TIMEOUT';
          return this.localDecision(
            intent,
            snapshot,
            'REJECT',
            code,
            `Human approval ${polled.terminalStatus ?? 'timed out'} (approval_id=${approvalId})`,
            'human_approval',
            serverSigned
          );
        }
        serverSigned = polled.decision;
        if (!(await this.verifyServerDecision(serverSigned))) {
          return this.localDecision(
            intent,
            snapshot,
            'REJECT',
            'A2M_INVALID_SIGNATURE',
            `Approved decision ${serverSigned.decision.decision_id} failed Ed25519 verification`,
            'ed25519_verify',
            serverSigned
          );
        }
      }

      const d = serverSigned.decision;
      if (d.verdict !== 'ACCEPT' && d.verdict !== 'RESIZE') {
        return this.localDecision(
          intent,
          snapshot,
          'REJECT',
          d.code ?? reply.error?.code ?? 'A2M_REJECTED',
          d.message ?? reply.error?.message ?? `A2M service returned verdict=${d.verdict}`,
          'a2m_finn_service',
          serverSigned
        );
      }

      // 5. Enforce client_hook invariants via @a2m-protocol/mcp (account, exact decimals, expiry, RESIZE bounds)
      try {
        assertClientHookDecision(d, sdkIntent, sdkSnapshot);
      } catch (err) {
        return this.localDecision(
          intent,
          snapshot,
          'REJECT',
          'A2M_DECISION_MISMATCH',
          (err as Error).message,
          'client_hook_invariants',
          serverSigned
        );
      }

      // Guard proxy forwards original OKX tool arguments verbatim; never forward an oversized order on RESIZE.
      if (d.verdict === 'RESIZE') {
        return this.localDecision(
          intent,
          snapshot,
          'REJECT',
          'A2M_RESIZE_REQUIRED',
          `A2M authorized resized qty=${d.qty} (requested ${d.requested_qty ?? sdkIntent.qty}); resubmit with qty=${d.qty}`,
          'a2m_finn_service',
          serverSigned
        );
      }

      const decision: Decision = {
        schema_version: 2,
        key_id: d.key_id,
        decision_id: d.decision_id,
        intent_id: d.intent_id,
        verdict: 'ACCEPT',
        enforcement: 'client_hook',
        mandate_id: d.mandate_id,
        venue: 'okx',
        tool_name: intent.tool_name,
        category: intent.category,
        instrument: d.instrument,
        side: intent.side,
        qty: intent.qty,
        estimated_notional_usd: Number(d.reserved_notional ?? intent.notional_usd ?? 0),
        reference_price: snapshot.reference_price,
        leverage: intent.leverage,
        client_order_id: d.client_order_id,
        account_key: d.account_key,
        reservation_id: d.reservation_id,
        message: 'Approved and verified against A2M Core Service (Finn)',
        rule_checks: [{ rule: 'a2m_finn_service', passed: true, detail: `decision_id=${d.decision_id}` }],
        issued_at: d.issued_at,
        expires_at: d.expires_at,
      };

      const signedDecision = this.signer.signDecision(decision);
      this.pendingServerDecisions.set(d.decision_id, serverSigned);
      return { allowed: true, signedDecision, reservationId: d.reservation_id };
    } catch (err) {
      const code = err instanceof A2MError ? err.code : 'A2M_UNAVAILABLE';
      const msg =
        err instanceof A2MError
          ? err.message
          : `A2M service unreachable (fail-closed): ${(err as Error).message}`;
      return this.localDecision(intent, snapshot, 'REJECT', code, msg, 'a2m_finn_service');
    }
  }

  async recordOutcome(params: {
    intent: OrderIntent;
    snapshot: AccountSnapshot;
    signedDecision: SignedDecision;
    reservationId?: string;
    receipt: VenueReceipt;
  }): Promise<void> {
    const decisionId = params.signedDecision.decision.decision_id;
    const serverSigned = this.pendingServerDecisions.get(decisionId);
    this.pendingServerDecisions.delete(decisionId);

    this.auditLog.append({
      intent: params.intent,
      snapshot_summary: this.snapshotSummary(params.snapshot),
      signed_decision: params.signedDecision,
      server_signed_decision: serverSigned,
      venue_receipt: params.receipt,
    });

    const acctKey = (serverSigned?.decision.account_key ??
      params.signedDecision.decision.account_key) as AccountKey | undefined;
    const clOrdId =
      serverSigned?.decision.client_order_id ?? params.signedDecision.decision.client_order_id;
    if (!acctKey || !clOrdId) return;

    const nowIso = new Date().toISOString();
    const report: ExecutionReport = {
      event_id: `ev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      type: params.receipt.ok ? 'order_acked' : 'order_rejected',
      state: params.receipt.ok ? 'working' : 'rejected',
      client_order_id: clOrdId,
      account_key: acctKey,
      venue_order_id: params.receipt.venue_order_id ?? '',
      reason: params.receipt.error,
      venue_ts: params.receipt.executed_at ?? nowIso,
      received_at: nowIso,
    };

    try {
      await this.client.reportExecution(report);
    } catch {
      // Local Ed25519 audit log already captured the unaltered server SignedDecision + receipt.
    }
  }

  close(): void {
    this.pendingServerDecisions.clear();
  }
}
