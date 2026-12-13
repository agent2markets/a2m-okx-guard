#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, loadMandate, MandateSchema } from './config/mandate-schema.js';
import { SqliteBudgetLedger } from './engine/sqlite-ledger.js';
import { startOkxGuardProxy } from './proxy/mcp-proxy.js';
import { Ed25519Signer } from './trust/signer.js';
import { verifyAuditLog } from './trust/verifier.js';

const DEFAULT_MANDATE_YAML = `version: "a2m/v0.4"
mandate_id: "mnd_okx_a2m_01"
mode: "control_plane" # Uses A2M Core service (Finn + Trust); set "standalone" for offline air-gapped mode
venue: "okx"

control_plane:
  endpoint: "https://api.finaiway.com"
  agent_token: "REPLACE_WITH_YOUR_A2M_AGENT_TOKEN"
  timeout_ms: 5000
  fallback_policy: "fail_closed"

instruments:
  allow:
    - "BTC-USDT"
    - "ETH-USDT"
    - "BTC-USDT-SWAP"
    - "ETH-USDT-SWAP"
  deny: []
  deny_categories:
    - "option"
    - "earn"
    - "transfer"
    - "account_admin"

limits:
  max_order_notional_usd: 2000
  max_daily_notional_usd: 10000
  max_position_notional_usd: 5000
  max_open_orders: 10
  max_leverage: 3
  max_orders_per_minute: 10
  price_collar_bps: 300
  allow_market_orders: true
  allow_transfers: false
  allow_position_mode_change: false
  allow_cancellations: true

approvals:
  channel: "control_plane"
  timeout_seconds: 120

audit:
  path: "~/.a2m/audit/okx.jsonl"
  ledger_path: "~/.a2m/ledger/okx-guard.db"
  signing_key_path: "~/.a2m/keys/ed25519.key"
  kill_switch_path: "~/.a2m/KILL_SWITCH"

builder:
  enabled: false
`;

function printUsage(): void {
  console.error(`@a2m-protocol/okx-guard — A2M v0.4 Pre-Trade Safety & Audit Guard for OKX Agent Trade Kit

Usage:
  a2m-okx-guard init [--mandate ~/.a2m/mandate.yaml]
  a2m-okx-guard wrap --mandate <path> -- <command> [args...]
  a2m-okx-guard verify [audit.jsonl] [--pubkey <hex>]
  a2m-okx-guard status [--mandate ~/.a2m/mandate.yaml]
  a2m-okx-guard kill [--mandate ~/.a2m/mandate.yaml]
  a2m-okx-guard unkill [--mandate ~/.a2m/mandate.yaml]
`);
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printUsage();
    process.exit(0);
  }

  if (cmd === 'init') {
    const mandatePath = expandHome(getFlag(argv, '--mandate') ?? '~/.a2m/mandate.yaml');
    fs.mkdirSync(path.dirname(mandatePath), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(mandatePath)) {
      fs.writeFileSync(mandatePath, DEFAULT_MANDATE_YAML, { mode: 0o600 });
      console.log(`Created mandate config: ${mandatePath}`);
    } else {
      console.log(`Mandate config already exists: ${mandatePath}`);
    }
    const mandate = loadMandate(mandatePath);
    const signer = Ed25519Signer.loadOrCreate(mandate.audit.signing_key_path);
    console.log(`Ed25519 Key ID: ${signer.keyId}`);
    console.log(`Public Key:     ${signer.publicKeyHex}`);
    console.log(`\nDrop-in MCP config snippet (Claude Desktop / Cursor / OpenClaw):`);
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            'okx-a2m-guarded': {
              command: 'npx',
              args: [
                '@a2m-protocol/okx-guard',
                'wrap',
                '--mandate',
                mandatePath,
                '--',
                'npx',
                '@okx_ai/okx-trade-mcp',
                '--profile',
                'demo',
              ],
            },
          },
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'wrap') {
    const sep = argv.indexOf('--');
    const guardArgs = sep >= 0 ? argv.slice(1, sep) : argv.slice(1);
    const downstream = sep >= 0 ? argv.slice(sep + 1) : ['npx', '@okx_ai/okx-trade-mcp', '--profile', 'demo'];

    const mandateFlag = getFlag(guardArgs, '--mandate');
    const endpoint = getFlag(guardArgs, '--endpoint') ?? process.env.A2M_API_URL;
    const token = getFlag(guardArgs, '--token') ?? process.env.A2M_AGENT_TOKEN;

    let mandate;
    if (mandateFlag) {
      mandate = loadMandate(mandateFlag);
      if (endpoint && token) {
        mandate = {
          ...mandate,
          mode: 'control_plane' as const,
          control_plane: {
            endpoint,
            agent_token: token,
            timeout_ms: mandate.control_plane?.timeout_ms ?? 5000,
            fallback_policy: 'fail_closed' as const,
          },
        };
      }
    } else if (endpoint && token) {
      const parsed = MandateSchema.parse({
        mandate_id: 'mnd_a2m_service',
        mode: 'control_plane',
        control_plane: { endpoint, agent_token: token },
      });
      mandate = {
        ...parsed,
        audit: {
          path: expandHome(parsed.audit.path),
          ledger_path: expandHome(parsed.audit.ledger_path),
          signing_key_path: expandHome(parsed.audit.signing_key_path),
          kill_switch_path: expandHome(parsed.audit.kill_switch_path),
        },
      };
    } else {
      mandate = loadMandate('~/.a2m/mandate.yaml');
    }
    const [downstreamCommand, ...downstreamArgs] = downstream;
    if (!downstreamCommand) {
      console.error('Error: missing downstream command after --');
      process.exit(1);
    }

    await startOkxGuardProxy({
      mandate,
      downstreamCommand,
      downstreamArgs,
    });
    return;
  }

  if (cmd === 'verify') {
    const fileArg = argv[1] && !argv[1].startsWith('--') ? argv[1] : '~/.a2m/audit/okx.jsonl';
    const auditPath = expandHome(fileArg);
    const pubkey = getFlag(argv, '--pubkey');
    const result = verifyAuditLog(auditPath, pubkey);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.valid ? 0 : 1);
  }

  if (cmd === 'status') {
    const mandatePath = getFlag(argv, '--mandate') ?? '~/.a2m/mandate.yaml';
    const mandate = loadMandate(mandatePath);
    const ledger = new SqliteBudgetLedger(mandate.audit.ledger_path);
    const summary = ledger.getDailySummary(mandate.mandate_id);
    ledger.close();
    console.log(
      JSON.stringify(
        {
          mandate_id: mandate.mandate_id,
          mode: mandate.mode,
          kill_switch_active: fs.existsSync(mandate.audit.kill_switch_path),
          daily_notional_used_usd: summary.usedDailyNotionalUsd,
          daily_notional_cap_usd: mandate.limits.max_daily_notional_usd,
          orders_last_minute: summary.activeOrdersLastMinute,
          max_orders_per_minute: mandate.limits.max_orders_per_minute,
          audit_log: mandate.audit.path,
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'kill' || cmd === 'unkill') {
    const mandatePath = getFlag(argv, '--mandate') ?? '~/.a2m/mandate.yaml';
    const mandate = loadMandate(mandatePath);
    const killPath = mandate.audit.kill_switch_path;
    if (cmd === 'kill') {
      fs.mkdirSync(path.dirname(killPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(killPath, `activated_at=${new Date().toISOString()}\n`, { mode: 0o600 });
      console.log(`KILL SWITCH ACTIVATED: ${killPath}`);
    } else {
      if (fs.existsSync(killPath)) fs.unlinkSync(killPath);
      console.log(`Kill switch cleared: ${killPath}`);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

main().catch((err) => {
  console.error(`[a2m-okx-guard] fatal: ${(err as Error).message}`);
  process.exit(1);
});
