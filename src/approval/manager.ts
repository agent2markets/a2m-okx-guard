import readline from 'node:readline';
import type { MandateConfig } from '../config/mandate-schema.js';
import type { Decision, OrderIntent } from '../engine/types.js';

export interface ApprovalOutcome {
  approved: boolean;
  reason: string;
}

export async function requestHumanApproval(params: {
  mandate: MandateConfig;
  intent: OrderIntent;
  decision: Decision;
}): Promise<ApprovalOutcome> {
  const { mandate, intent, decision } = params;
  const channel = mandate.approvals.channel;

  if (channel === 'none') {
    return {
      approved: false,
      reason: `Order $${decision.estimated_notional_usd.toFixed(2)} exceeds human approval threshold $${mandate.approvals.require_human_above_usd} and no approval channel is configured`,
    };
  }

  if (channel === 'webhook' || channel === 'feishu') {
    if (!mandate.approvals.webhook_url) {
      return { approved: false, reason: 'Approval webhook_url is not configured' };
    }
    const payload =
      channel === 'feishu'
        ? {
            msg_type: 'text',
            content: {
              text: `[A2M Guard Approval Required]\nDecision: ${decision.decision_id}\nInstrument: ${intent.instrument}\nSide: ${intent.side ?? 'n/a'}\nEstimated Notional: $${decision.estimated_notional_usd.toFixed(2)}\nMandate: ${mandate.mandate_id}`,
            },
          }
        : {
            type: 'a2m.approval_required',
            decision_id: decision.decision_id,
            mandate_id: mandate.mandate_id,
            intent,
            estimated_notional_usd: decision.estimated_notional_usd,
          };

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), mandate.approvals.timeout_seconds * 1000);
      const res = await fetch(mandate.approvals.webhook_url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        return { approved: false, reason: `Approval webhook returned HTTP ${res.status}` };
      }
      const text = await res.text();
      try {
        const json = JSON.parse(text) as { approved?: boolean; reason?: string };
        if (json.approved === true) {
          return { approved: true, reason: json.reason ?? 'approved via webhook' };
        }
        return { approved: false, reason: json.reason ?? 'not explicitly approved by webhook (fail-closed)' };
      } catch {
        return { approved: false, reason: 'Webhook notified; explicit approval confirmation required (fail-closed)' };
      }
    } catch (err) {
      return { approved: false, reason: `Approval webhook error: ${(err as Error).message}` };
    }
  }

  if (channel === 'tty') {
    if (!process.stderr.isTTY) {
      return { approved: false, reason: 'TTY approval requested but no interactive TTY is attached (fail-closed)' };
    }
    return new Promise<ApprovalOutcome>((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      const timer = setTimeout(() => {
        rl.close();
        resolve({ approved: false, reason: `TTY approval timed out after ${mandate.approvals.timeout_seconds}s` });
      }, mandate.approvals.timeout_seconds * 1000);

      rl.question(
        `\n[A2M GUARD] Approve ${intent.tool_name} on ${intent.instrument} ($${decision.estimated_notional_usd.toFixed(2)})? [y/N]: `,
        (answer) => {
          clearTimeout(timer);
          rl.close();
          const ok = answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes';
          resolve({ approved: ok, reason: ok ? 'approved via TTY' : 'denied via TTY' });
        }
      );
    });
  }

  return { approved: false, reason: `Unsupported approval channel: ${channel}` };
}
