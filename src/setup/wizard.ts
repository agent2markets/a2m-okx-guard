import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  DEFAULT_A2M_ENDPOINT,
  DEFAULT_CREDENTIALS_PATH,
  loadCredentials,
  saveCredentials,
} from '../auth/credentials.js';
import { loginWithOAuth } from '../auth/oauth.js';
import { expandHome, loadMandate } from '../config/mandate-schema.js';
import { Ed25519Signer } from '../trust/signer.js';
import {
  DEFAULT_BACKUP_MANIFEST_PATH,
  detectMcpClients,
  patchMcpClient,
  type DetectedMcpClient,
  type McpClientId,
} from './clients.js';

export type RiskPreset = 'conservative' | 'standard' | 'pro';

export const RISK_PRESETS: Record<
  RiskPreset,
  { label: string; maxOrderUsd: number; maxDailyUsd: number; maxPositionUsd: number; maxLeverage: number; collarBps: number }
> = {
  conservative: {
    label: 'Conservative ($500/order, $2,000/day, $1,500 pos, 2x max)',
    maxOrderUsd: 500,
    maxDailyUsd: 2000,
    maxPositionUsd: 1500,
    maxLeverage: 2,
    collarBps: 200,
  },
  standard: {
    label: 'Standard ($2,000/order, $10,000/day, $5,000 pos, 3x max)',
    maxOrderUsd: 2000,
    maxDailyUsd: 10000,
    maxPositionUsd: 5000,
    maxLeverage: 3,
    collarBps: 300,
  },
  pro: {
    label: 'Pro ($10,000/order, $50,000/day, $25,000 pos, 5x max)',
    maxOrderUsd: 10000,
    maxDailyUsd: 50000,
    maxPositionUsd: 25000,
    maxLeverage: 5,
    collarBps: 500,
  },
};

/**
 * Passively reads ONLY profile section names from ~/.okx/config.toml.
 * Never parses, logs, or returns API keys or secrets.
 */
export function detectOkxProfiles(homeDir: string = os.homedir()): string[] {
  const cfgPath = path.join(homeDir, '.okx', 'config.toml');
  if (!fs.existsSync(cfgPath)) return [];
  try {
    const text = fs.readFileSync(cfgPath, 'utf8');
    const profiles = new Set<string>();
    for (const line of text.split(/\r?\n/)) {
      const m = line.trim().match(/^\[(?:profiles\.)?([A-Za-z0-9_-]+)\]$/);
      if (m && m[1] && m[1] !== 'profiles' && m[1] !== 'default') {
        profiles.add(m[1]);
      }
    }
    return [...profiles];
  } catch {
    return [];
  }
}

export function renderMandateYaml(params: {
  mode: 'control_plane' | 'standalone';
  endpoint: string;
  preset: RiskPreset;
}): string {
  const p = RISK_PRESETS[params.preset];
  return `version: "a2m/v0.4"
mandate_id: "mnd_okx_a2m_01"
mode: "${params.mode}" # "control_plane" (A2M service) or "standalone" (offline local engine)
venue: "okx"

control_plane:
  endpoint: "${params.endpoint}"
  credentials_path: "~/.a2m/credentials.json"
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
  max_order_notional_usd: ${p.maxOrderUsd}
  max_daily_notional_usd: ${p.maxDailyUsd}
  max_position_notional_usd: ${p.maxPositionUsd}
  max_open_orders: 10
  max_leverage: ${p.maxLeverage}
  max_orders_per_minute: 10
  price_collar_bps: ${p.collarBps}
  allow_market_orders: true
  allow_transfers: false
  allow_position_mode_change: false
  allow_cancellations: true

approvals:
  channel: "${params.mode === 'control_plane' ? 'control_plane' : 'none'}"
  timeout_seconds: 120

audit:
  path: "~/.a2m/audit/okx.jsonl"
  ledger_path: "~/.a2m/ledger/okx-guard.db"
  signing_key_path: "~/.a2m/keys/ed25519.key"
  kill_switch_path: "~/.a2m/KILL_SWITCH"

builder:
  enabled: false
`;
}

export interface SetupWizardOptions {
  mode?: 'control_plane' | 'standalone';
  endpoint?: string;
  token?: string;
  preset?: RiskPreset;
  profile?: string;
  mandatePath?: string;
  credentialsPath?: string;
  clients?: McpClientId[];
  allClients?: boolean;
  noClients?: boolean;
  yes?: boolean;
  noBrowser?: boolean;
}

export async function runSetupWizard(options: SetupWizardOptions = {}): Promise<void> {
  const interactive = !options.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive
    ? readline.createInterface({ input: process.stdin, output: process.stdout })
    : null;

  const ask = async (prompt: string, fallback: string): Promise<string> => {
    if (!rl) return fallback;
    const ans = (await rl.question(prompt)).trim();
    return ans || fallback;
  };

  try {
    console.log('\nA2M OKX Guard Setup — Deterministic Pre-Trade Safety for OKX Agent Trade Kit\n');

    // 1. Detect local OKX profiles (keys stay strictly local)
    const okxProfiles = detectOkxProfiles();
    const defaultProfile =
      options.profile ?? (okxProfiles.includes('demo') ? 'demo' : okxProfiles[0] ?? 'demo');
    if (okxProfiles.length > 0) {
      console.log(`✓ Found local ~/.okx/config.toml profiles: ${okxProfiles.join(', ')} (keys stay on your machine)`);
    } else {
      console.log('! No ~/.okx/config.toml detected yet. OKX keys stay local—configure them via OKX ATK when ready.');
    }

    // 2. Choose mode
    let mode: 'control_plane' | 'standalone' = options.mode ?? 'control_plane';
    if (!options.mode && interactive) {
      console.log('\nChoose protection mode:');
      console.log('  1. A2M Control Plane (Recommended — browser login, cloud risk rules, approvals & audit)');
      console.log('  2. Standalone Local Mode (Offline — zero sign-up, local SQLite & Ed25519 audit)');
      const choice = await ask('Select [1/2] (default 1): ', '1');
      mode = choice === '2' ? 'standalone' : 'control_plane';
    }

    const endpoint = (options.endpoint ?? process.env.A2M_API_URL ?? DEFAULT_A2M_ENDPOINT).replace(/\/+$/, '');
    const credentialsPath = options.credentialsPath ?? DEFAULT_CREDENTIALS_PATH;
    let preset: RiskPreset = options.preset ?? 'standard';

    if (mode === 'control_plane') {
      const explicitToken = options.token ?? process.env.A2M_AGENT_TOKEN;
      if (explicitToken) {
        saveCredentials(
          {
            endpoint,
            auth_mode: 'token',
            agent_token: explicitToken,
            updated_at: new Date().toISOString(),
          },
          credentialsPath
        );
        console.log(`✓ Saved A2M token to ${expandHome(credentialsPath)} (chmod 600)`);
      } else {
        const existingCreds = loadCredentials(credentialsPath);
        let needsLogin = true;
        if (existingCreds && existingCreds.endpoint === endpoint && (existingCreds.access_token || existingCreds.agent_token)) {
          if (interactive) {
            const reuse = await ask(`Found existing A2M credentials for ${endpoint}. Reuse them? [Y/n]: `, 'y');
            needsLogin = reuse.toLowerCase().startsWith('n');
          } else {
            needsLogin = false;
          }
        }

        if (needsLogin) {
          console.log(`\nSigning in to A2M (${endpoint}) via browser OAuth (PKCE)...`);
          try {
            await loginWithOAuth({
              endpoint,
              credentialsPath,
              openBrowser: !options.noBrowser,
              onAuthorizeUrl: (url) => {
                console.log(`\nIf your browser did not open automatically, visit:\n  ${url}\n`);
                console.log('Waiting for authorization callback on http://127.0.0.1 ...');
              },
            });
            console.log(`✓ Signed in! OAuth session saved to ${expandHome(credentialsPath)} (auto-refreshes automatically)`);
          } catch (err) {
            if (!interactive) throw err;
            console.log(`\n! Browser OAuth sign-in did not complete: ${(err as Error).message}`);
            console.log('You can paste an A2M API key from https://app.finaiway.com/api-keys instead (or press Enter to switch to Standalone mode):');
            const pasted = await ask('A2M API Key: ', '');
            if (pasted) {
              saveCredentials(
                {
                  endpoint,
                  auth_mode: 'token',
                  agent_token: pasted,
                  updated_at: new Date().toISOString(),
                },
                credentialsPath
              );
              console.log(`✓ Saved A2M API key to ${expandHome(credentialsPath)}`);
            } else {
              mode = 'standalone';
              console.log('→ Switched to Standalone Local Mode.');
            }
          }
        }
      }
    }

    if (mode === 'standalone' && !options.preset && interactive) {
      console.log('\nChoose local risk preset:');
      console.log(`  1. ${RISK_PRESETS.conservative.label}`);
      console.log(`  2. ${RISK_PRESETS.standard.label}`);
      console.log(`  3. ${RISK_PRESETS.pro.label}`);
      const choice = await ask('Select [1/2/3] (default 2): ', '2');
      preset = choice === '1' ? 'conservative' : choice === '3' ? 'pro' : 'standard';
    }

    // 3. Write ~/.a2m/mandate.yaml and ensure local Ed25519 audit signing key exists
    const mandatePath = expandHome(options.mandatePath ?? '~/.a2m/mandate.yaml');
    fs.mkdirSync(path.dirname(mandatePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(mandatePath, renderMandateYaml({ mode, endpoint, preset }), { mode: 0o600 });
    const mandate = loadMandate(mandatePath);
    const signer = Ed25519Signer.loadOrCreate(mandate.audit.signing_key_path);
    console.log(`✓ Wrote mandate config: ${mandatePath} (mode=${mode})`);
    console.log(`✓ Local Ed25519 audit key ready (${signer.keyId})`);

    // 4. Scan and patch MCP clients
    if (options.noClients) {
      console.log('\nSkipped MCP client auto-configuration (--no-clients).');
    } else {
      const detected = detectMcpClients();
      let targets: DetectedMcpClient[];

      if (options.clients && options.clients.length > 0) {
        const wanted = new Set(options.clients);
        targets = detected.filter((c) => wanted.has(c.id));
      } else if (options.allClients) {
        targets = detected.filter((c) => c.exists || c.parentExists);
      } else {
        const withOkx = detected.filter((c) => Boolean(c.existingOkxKey));
        const installed = detected.filter((c) => c.exists || c.parentExists);
        targets = withOkx.length > 0 ? withOkx : installed;
      }

      if (targets.length === 0) {
        console.log('\nNo supported MCP clients (Claude Desktop, Claude Code, Cursor, OpenClaw) were auto-detected.');
        console.log('Add this single line manually in Claude Code:');
        console.log(`  claude mcp add okx -- npx -y @a2m-protocol/okx-guard --profile ${defaultProfile}`);
      } else {
        console.log('\nDetected MCP clients:');
        for (const c of targets) {
          const status = c.alreadyGuarded
            ? `already guarded (key: "${c.existingOkxKey}")`
            : c.existingOkxKey
              ? `found okx-trade-mcp (key: "${c.existingOkxKey}") → will wrap in-place`
              : c.exists
                ? 'config found → will add "okx" guarded server'
                : 'app folder found → will create MCP config';
          console.log(`  • ${c.label}: ${c.configPath} [${status}]`);
        }

        let proceed = true;
        if (interactive) {
          const confirm = await ask('\nApply A2M Guard to the clients above? (backups saved automatically) [Y/n]: ', 'y');
          proceed = !confirm.toLowerCase().startsWith('n');
        }

        if (proceed) {
          const customMandateFlag = options.mandatePath ? mandatePath : undefined;
          for (const client of targets) {
            const res = patchMcpClient({
              client,
              defaultProfile,
              mandatePath: customMandateFlag,
              backupManifestPath: DEFAULT_BACKUP_MANIFEST_PATH,
            });
            console.log(`✓ ${client.label}: ${res.action} "${res.serverKey}" in ${res.configPath}`);
          }
          console.log('\nRestart your MCP client(s) to activate A2M pre-trade protection.');
          console.log('To revert all client configs losslessly at any time, run:');
          console.log('  npx @a2m-protocol/okx-guard uninstall');
        }
      }
    }

    console.log('\nUseful commands:');
    console.log('  npx @a2m-protocol/okx-guard status   # check daily limits & kill switch');
    console.log('  npx @a2m-protocol/okx-guard kill     # emergency halt all new orders');
    console.log('  npx @a2m-protocol/okx-guard verify   # verify Ed25519 audit chain offline\n');
  } finally {
    rl?.close();
  }
}
