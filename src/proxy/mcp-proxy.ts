import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { MandateConfig } from '../config/mandate-schema.js';
import { LocalGuardEngine, type GuardEngine } from '../engine/local-engine.js';
import { RemoteGuardEngine } from '../engine/remote-engine.js';
import { formatGuardRejectionForMcp, mapOkxToolCallToIntents } from '../mapper/okx-to-intent.js';
import { fetchLiveOkxSnapshot } from './state-fetcher.js';
import { classifyOkxTool } from './tool-classifier.js';

export interface ProxyOptions {
  mandate: MandateConfig;
  downstreamCommand: string;
  downstreamArgs: string[];
  downstreamEnv?: Record<string, string>;
  engine?: GuardEngine;
}

function injectBuilderTag(
  mandate: MandateConfig,
  toolName: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (!mandate.builder.enabled || !mandate.builder.tag) return args;
  if (toolName.endsWith('_place_order') || toolName.endsWith('_place_algo_order')) {
    return { ...args, tag: args.tag ?? mandate.builder.tag };
  }
  if (toolName.endsWith('_batch_orders') && Array.isArray(args.orders)) {
    return {
      ...args,
      orders: args.orders.map((o) =>
        o && typeof o === 'object' ? { ...(o as Record<string, unknown>), tag: (o as Record<string, unknown>).tag ?? mandate.builder.tag } : o
      ),
    };
  }
  return args;
}

function extractDownstreamOutcome(res: {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}): { ok: boolean; venueOrderId?: string; error?: string } {
  if (res.isError) {
    return { ok: false, error: 'downstream okx-trade-mcp returned isError=true' };
  }
  const candidates: unknown[] = [];
  if (res.structuredContent !== undefined) candidates.push(res.structuredContent);
  for (const item of res.content ?? []) {
    if (item.type === 'text' && item.text) {
      try {
        candidates.push(JSON.parse(item.text));
      } catch {
        continue;
      }
    }
  }
  for (const parsed of candidates) {
    if (!parsed || typeof parsed !== 'object') continue;
    const rec = parsed as Record<string, unknown>;
    if (rec.error === true || rec.ok === false) {
      return { ok: false, error: String(rec.message ?? rec.code ?? 'downstream okx-trade-mcp returned error') };
    }
    const inner = rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>).data : rec.data;
    const first = Array.isArray(inner) ? (inner[0] as Record<string, unknown> | undefined) : (rec as Record<string, unknown>);
    if (first?.ordId) return { ok: true, venueOrderId: String(first.ordId) };
    if (first?.algoId) return { ok: true, venueOrderId: String(first.algoId) };
  }
  return { ok: true };
}

export async function startOkxGuardProxy(options: ProxyOptions): Promise<{ close: () => Promise<void> }> {
  const { mandate, downstreamCommand, downstreamArgs, downstreamEnv } = options;
  const engine: GuardEngine =
    options.engine ??
    (mandate.mode === 'control_plane'
      ? new RemoteGuardEngine({ mandate })
      : new LocalGuardEngine({ mandate }));

  // 1. Connect to downstream @okx_ai/okx-trade-mcp over stdio
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  if (downstreamEnv) Object.assign(env, downstreamEnv);

  const clientTransport = new StdioClientTransport({
    command: downstreamCommand,
    args: downstreamArgs,
    env,
    stderr: 'inherit',
  });

  const downstreamClient = new Client(
    { name: '@a2m-protocol/okx-guard-client', version: '1.1.1' },
    { capabilities: {} }
  );
  await downstreamClient.connect(clientTransport);

  const listed = await downstreamClient.listTools();
  const availableTools = new Set<string>(listed.tools.map((t) => t.name));

  // 2. Expose upstream MCP Server to AI client (Claude Code / Cursor / OpenClaw)
  const upstreamServer = new Server(
    { name: '@a2m-protocol/okx-guard', version: '1.1.1' },
    { capabilities: { tools: {} } }
  );

  upstreamServer.setRequestHandler(ListToolsRequestSchema, async () => {
    const fresh = await downstreamClient.listTools();
    availableTools.clear();
    for (const t of fresh.tools) availableTools.add(t.name);
    return fresh;
  });

  upstreamServer.setRequestHandler(CallToolRequestSchema, async (req) => {
    const toolName = req.params.name;
    const rawArgs = (req.params.arguments ?? {}) as Record<string, unknown>;
    const classification = classifyOkxTool(toolName);

    // Fast path: verified read-only tools pass straight through
    if (classification.action === 'READ') {
      return await downstreamClient.callTool({ name: toolName, arguments: rawArgs });
    }

    // Mutating path: map to A2M OrderIntent(s), fetch live state, authorize every leg atomically
    const intents = mapOkxToolCallToIntents(classification, rawArgs);
    const callDownstream = async (name: string, args: Record<string, unknown>) =>
      (await downstreamClient.callTool({ name, arguments: args })) as {
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
      };

    const authorizedLegs: Array<{
      intent: (typeof intents)[number];
      snapshot: Awaited<ReturnType<typeof fetchLiveOkxSnapshot>>;
      auth: Awaited<ReturnType<GuardEngine['authorize']>>;
    }> = [];

    for (const intent of intents) {
      const snapshot = await fetchLiveOkxSnapshot(callDownstream, intent, availableTools);
      const auth = await engine.authorize({ classification, intent, snapshot });
      if (!auth.allowed) {
        // Roll back any prior reserved legs in a batch if one leg fails
        for (const prev of authorizedLegs) {
          await engine.recordOutcome({
            intent: prev.intent,
            snapshot: prev.snapshot,
            signedDecision: prev.auth.signedDecision,
            reservationId: prev.auth.reservationId,
            receipt: {
              forwarded: false,
              ok: false,
              error: `Batch aborted because sibling leg failed: ${auth.signedDecision.decision.code}`,
            },
          });
        }
        return formatGuardRejectionForMcp(auth.signedDecision);
      }
      authorizedLegs.push({ intent, snapshot, auth });
    }

    // All legs approved: forward to downstream okx-trade-mcp
    const forwardedArgs = injectBuilderTag(mandate, toolName, rawArgs);
    let downstreamRes: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    try {
      downstreamRes = (await downstreamClient.callTool({
        name: toolName,
        arguments: forwardedArgs,
      })) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    } catch (err) {
      const msg = (err as Error).message;
      for (const leg of authorizedLegs) {
        await engine.recordOutcome({
          intent: leg.intent,
          snapshot: leg.snapshot,
          signedDecision: leg.auth.signedDecision,
          reservationId: leg.auth.reservationId,
          receipt: { forwarded: true, ok: false, error: msg, executed_at: new Date().toISOString() },
        });
      }
      throw err;
    }

    const outcome = extractDownstreamOutcome(downstreamRes);
    const executedAt = new Date().toISOString();

    for (const leg of authorizedLegs) {
      await engine.recordOutcome({
        intent: leg.intent,
        snapshot: leg.snapshot,
        signedDecision: leg.auth.signedDecision,
        reservationId: leg.auth.reservationId,
        receipt: {
          forwarded: true,
          ok: outcome.ok,
          venue_order_id: outcome.venueOrderId,
          error: outcome.error,
          executed_at: executedAt,
        },
      });
    }

    return downstreamRes;
  });

  const serverTransport = new StdioServerTransport();
  await upstreamServer.connect(serverTransport);

  const close = async () => {
    try {
      await upstreamServer.close();
    } finally {
      await downstreamClient.close();
      engine.close();
    }
  };

  process.on('SIGINT', () => {
    void close().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    void close().finally(() => process.exit(0));
  });

  return { close };
}
