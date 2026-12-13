#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_A2M_ENDPOINT,
  DEFAULT_CREDENTIALS_PATH,
  deleteCredentials,
  loadCredentials,
} from './auth/credentials.js';
import { loginWithOAuth } from './auth/oauth.js';
import { KNOWN_SUBCOMMANDS, parseProxyInvocation, resolveRuntimeMandate } from './cli-args.js';
import { expandHome, loadMandate } from './config/mandate-schema.js';
import { SqliteBudgetLedger } from './engine/sqlite-ledger.js';
import { startOkxGuardProxy } from './proxy/mcp-proxy.js';
import {
  ALL_CLIENT_IDS,
  DEFAULT_BACKUP_MANIFEST_PATH,
  uninstallMcpClients,
  type McpClientId,
} from './setup/clients.js';
import { renderMandateYaml, runSetupWizard, type RiskPreset } from './setup/wizard.js';
import { Ed25519Signer } from './trust/signer.js';
import { verifyAuditLog } from './trust/verifier.js';

const PACKAGE_VERSION = '1.2.0';

function printUsage(): void {
  console.error(`@a2m-protocol/okx-guard v${PACKAGE_VERSION} — A2M v0.4 Pre-Trade Safety & Audit Guard for OKX Agent Trade Kit

Quickstart:
  npx @a2m-protocol/okx-guard setup [--client <client>] [--profile <name>] [--modules <list>]
  npx @a2m-protocol/okx-guard [--profile <name>] [--modules <list>]
  npx @a2m-protocol/okx-guard uninstall

Clients for --client:
  claude-desktop, claude-code, cursor, windsurf, vscode, openclaw

Commands:
  setup       Sign in to A2M (browser OAuth) and configure MCP client(s) in one step (pass --offline for local mode)
  login       Sign in to A2M via browser OAuth PKCE and save auto-refreshing session
  logout      Remove locally stored A2M credentials
  uninstall   Losslessly restore original MCP client configs
  init        Create ~/.a2m/mandate.yaml and local Ed25519 audit signing key
  wrap        Wrap an explicit downstream command: wrap [flags] -- <command> [args...]
  status      Show active mode, auth session, and kill-switch state
  kill        Activate emergency kill switch (blocks new orders immediately)
  unkill      Clear emergency kill switch
  verify      Verify Ed25519 SignedDecision signatures and SHA-256 audit hash chain
`);
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function hasFlag(args: string[], ...names: string[]): boolean {
  return names.some((n) => args.includes(n));
}

function parseClientFlags(argv: string[]): McpClientId[] | undefined {
  const validSet = new Set<string>(ALL_CLIENT_IDS);
  const collected: McpClientId[] = [];
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--client' || argv[i] === '--clients') && argv[i + 1]) {
      for (const raw of argv[i + 1].split(',')) {
        const id = raw.trim();
        if (!id) continue;
        if (!validSet.has(id)) {
          throw new Error(`Unknown --client "${id}". Supported: ${ALL_CLIENT_IDS.join(', ')}`);
        }
        collected.push(id as McpClientId);
      }
      i++;
    }
  }
  return collected.length > 0 ? [...new Set(collected)] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (cmd === '-h' || cmd === '--help' || (!cmd && process.stdin.isTTY)) {
    printUsage();
    process.exit(0);
  }

  if (cmd === '-v' || cmd === '--version') {
    console.log(PACKAGE_VERSION);
    process.exit(0);
  }

  // Direct passthrough mode: e.g. `npx @a2m-protocol/okx-guard --profile demo` or piped MCP stdio
  if (!cmd || !KNOWN_SUBCOMMANDS.has(cmd)) {
    const parsed = parseProxyInvocation(argv);
    const mandate = resolveRuntimeMandate({
      mandatePath: parsed.mandatePath,
      endpoint: parsed.endpoint,
      token: parsed.token,
      credentialsPath: parsed.credentialsPath,
      mode: parsed.mode,
    });
    await startOkxGuardProxy({
      mandate,
      downstreamCommand: parsed.downstreamCommand,
      downstreamArgs: parsed.downstreamArgs,
    });
    return;
  }

  if (cmd === 'setup') {
    const modeArg = getFlag(argv, '--mode');
    const mode = modeArg === 'standalone' || modeArg === 'control_plane' ? modeArg : undefined;
    const presetArg = getFlag(argv, '--preset');
    const preset: RiskPreset | undefined =
      presetArg === 'conservative' || presetArg === 'standard' || presetArg === 'pro' ? presetArg : undefined;
    const clients = parseClientFlags(argv);

    await runSetupWizard({
      mode,
      offline: hasFlag(argv, '--offline', '--standalone'),
      relogin: hasFlag(argv, '--relogin'),
      endpoint: getFlag(argv, '--endpoint'),
      token: getFlag(argv, '--token'),
      preset,
      profile: getFlag(argv, '--profile'),
      modules: getFlag(argv, '--modules'),
      mandatePath: getFlag(argv, '--mandate'),
      credentialsPath: getFlag(argv, '--credentials'),
      clients,
      allClients: hasFlag(argv, '--all-clients'),
      noClients: hasFlag(argv, '--no-clients'),
      noBrowser: hasFlag(argv, '--no-browser'),
    });
    return;
  }

  if (cmd === 'login') {
    const endpoint = getFlag(argv, '--endpoint') ?? process.env.A2M_API_URL ?? DEFAULT_A2M_ENDPOINT;
    const credentialsPath = getFlag(argv, '--credentials') ?? DEFAULT_CREDENTIALS_PATH;
    console.log(`Opening browser to sign in to A2M (${endpoint})...`);
    const creds = await loginWithOAuth({
      endpoint,
      credentialsPath,
      openBrowser: !hasFlag(argv, '--no-browser'),
      onAuthorizeUrl: (url) => {
        console.log(`  ${url}\nWaiting for callback on http://127.0.0.1 ...`);
      },
    });
    console.log(`✓ Signed in to ${creds.endpoint}. Session saved to ${expandHome(credentialsPath)} (chmod 600).`);
    return;
  }

  if (cmd === 'logout') {
    const credentialsPath = getFlag(argv, '--credentials') ?? DEFAULT_CREDENTIALS_PATH;
    const removed = deleteCredentials(credentialsPath);
    console.log(removed ? `Removed credentials: ${expandHome(credentialsPath)}` : 'No stored credentials found.');
    return;
  }

  if (cmd === 'uninstall') {
    const result = uninstallMcpClients(DEFAULT_BACKUP_MANIFEST_PATH);
    if (result.restored.length === 0 && result.skipped.length === 0) {
      console.log('No A2M OKX Guard client changes found in ~/.a2m/setup-backups.json.');
      return;
    }
    for (const item of result.restored) {
      console.log(`✓ ${item.clientId}: ${item.action} "${item.serverKey}" in ${item.configPath}`);
    }
    for (const item of result.skipped) {
      console.log(`! Skipped ${item.configPath}: ${item.reason}`);
    }
    console.log('\nRestart your MCP client(s) to apply the restored configuration.');
    return;
  }

  if (cmd === 'init') {
    const mandatePath = expandHome(getFlag(argv, '--mandate') ?? '~/.a2m/mandate.yaml');
    const endpoint = getFlag(argv, '--endpoint') ?? process.env.A2M_API_URL ?? DEFAULT_A2M_ENDPOINT;
    const modeArg = getFlag(argv, '--mode');
    const mode = modeArg === 'standalone' || hasFlag(argv, '--offline') ? 'standalone' : 'control_plane';
    fs.mkdirSync(path.dirname(mandatePath), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(mandatePath)) {
      fs.writeFileSync(mandatePath, renderMandateYaml({ mode, endpoint, preset: 'standard' }), { mode: 0o600 });
      console.log(`Created mandate config: ${mandatePath}`);
    } else {
      console.log(`Mandate config already exists: ${mandatePath}`);
    }
    const mandate = loadMandate(mandatePath);
    const signer = Ed25519Signer.loadOrCreate(mandate.audit.signing_key_path);
    console.log(`Ed25519 Key ID: ${signer.keyId}`);
    console.log(`Public Key:     ${signer.publicKeyHex}`);
    return;
  }

  if (cmd === 'wrap') {
    const parsed = parseProxyInvocation(argv);
    const mandate = resolveRuntimeMandate({
      mandatePath: parsed.mandatePath,
      endpoint: parsed.endpoint,
      token: parsed.token,
      credentialsPath: parsed.credentialsPath,
      mode: parsed.mode,
    });
    await startOkxGuardProxy({
      mandate,
      downstreamCommand: parsed.downstreamCommand,
      downstreamArgs: parsed.downstreamArgs,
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
    const mandate = resolveRuntimeMandate({
      mandatePath: fs.existsSync(expandHome(mandatePath)) ? mandatePath : undefined,
    });
    const creds = loadCredentials(mandate.control_plane?.credentials_path ?? DEFAULT_CREDENTIALS_PATH);
    const killActive = fs.existsSync(mandate.audit.kill_switch_path);

    if (mandate.mode === 'control_plane') {
      const ep = mandate.control_plane?.endpoint ?? DEFAULT_A2M_ENDPOINT;
      let isFinaiWay = false;
      try {
        const host = new URL(ep).hostname.toLowerCase();
        isFinaiWay = host === 'finaiway.com' || host.endsWith('.finaiway.com');
      } catch {
        isFinaiWay = false;
      }
      console.log(
        JSON.stringify(
          {
            mode: 'control_plane',
            endpoint: ep,
            mandate_source: isFinaiWay
              ? 'a2m_control_plane (manage rules at https://app.finaiway.com/mandates)'
              : `a2m_control_plane (${ep})`,
            auth: creds
              ? {
                  mode: creds.auth_mode,
                  has_refresh_token: Boolean(creds.refresh_token),
                  expires_at: creds.expires_at ? new Date(creds.expires_at).toISOString() : undefined,
                }
              : process.env.A2M_AGENT_TOKEN || mandate.control_plane?.agent_token
                ? { mode: 'static_token' }
                : { mode: 'missing' },
            kill_switch_active: killActive,
            audit_log: mandate.audit.path,
          },
          null,
          2
        )
      );
      return;
    }

    const ledger = new SqliteBudgetLedger(mandate.audit.ledger_path);
    const summary = ledger.getDailySummary(mandate.mandate_id);
    ledger.close();
    console.log(
      JSON.stringify(
        {
          mode: 'standalone',
          mandate_id: mandate.mandate_id,
          kill_switch_active: killActive,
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
    const killPath = fs.existsSync(expandHome(mandatePath))
      ? loadMandate(mandatePath).audit.kill_switch_path
      : expandHome('~/.a2m/KILL_SWITCH');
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
