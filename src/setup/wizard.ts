import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  offline?: boolean;
  relogin?: boolean;
  endpoint?: string;
  token?: string;
  preset?: RiskPreset;
  profile?: string;
  modules?: string;
  mandatePath?: string;
  credentialsPath?: string;
  clients?: McpClientId[];
  allClients?: boolean;
  noClients?: boolean;
  noBrowser?: boolean;
}

/**
 * Zero-question setup aligned with `@okx_ai/okx-trade-mcp setup`:
 * 1. Authenticates with A2M via browser OAuth PKCE (reusing any valid session unless --relogin),
 *    or configures offline standalone mode when `--offline` / `--mode standalone` is passed.
 * 2. Patches the requested `--client` (or auto-detected installed clients) immediately with
 *    lossless backups in `~/.a2m/setup-backups.json`.
 */
export async function runSetupWizard(options: SetupWizardOptions = {}): Promise<void> {
  const mode: 'control_plane' | 'standalone' =
    options.offline || options.mode === 'standalone' ? 'standalone' : 'control_plane';
  const endpoint = (options.endpoint ?? process.env.A2M_API_URL ?? DEFAULT_A2M_ENDPOINT).replace(/\/+$/, '');
  const credentialsPath = options.credentialsPath ?? DEFAULT_CREDENTIALS_PATH;
  const preset: RiskPreset = options.preset ?? 'standard';

  console.log('\nA2M OKX Guard Setup\n');

  // 1. Authenticate (control_plane default) or prepare offline preset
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
      console.log(`✓ Saved A2M token (${expandHome(credentialsPath)})`);
    } else {
      const existingCreds = loadCredentials(credentialsPath);
      const hasValidExisting =
        !options.relogin &&
        existingCreds &&
        existingCreds.endpoint === endpoint &&
        Boolean(existingCreds.access_token || existingCreds.agent_token);

      if (hasValidExisting) {
        console.log(`✓ Reusing A2M session for ${endpoint} (${expandHome(credentialsPath)})`);
      } else {
        console.log(`Opening browser to sign in to A2M (${endpoint})...`);
        await loginWithOAuth({
          endpoint,
          credentialsPath,
          openBrowser: !options.noBrowser,
          onAuthorizeUrl: (url) => {
            console.log(`  ${url}\nWaiting for callback on http://127.0.0.1 ...`);
          },
        });
        console.log(`✓ Signed in to A2M (auto-refreshing session saved to ${expandHome(credentialsPath)})`);
      }
    }
  } else {
    console.log(`✓ Offline standalone mode (${RISK_PRESETS[preset].label})`);
  }

  // 2. Write ~/.a2m/mandate.yaml and ensure local Ed25519 audit signing key exists
  const mandatePath = expandHome(options.mandatePath ?? '~/.a2m/mandate.yaml');
  fs.mkdirSync(path.dirname(mandatePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(mandatePath, renderMandateYaml({ mode, endpoint, preset }), { mode: 0o600 });
  const mandate = loadMandate(mandatePath);
  Ed25519Signer.loadOrCreate(mandate.audit.signing_key_path);

  // 3. Patch MCP clients immediately (matching okx-trade-mcp zero-prompt ergonomics)
  if (!options.noClients) {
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
      console.log('\nNo MCP clients auto-detected. Run with --client <claude-desktop|cursor|claude-code|windsurf|vscode|openclaw>.');
    } else {
      const customMandateFlag = options.mandatePath ? mandatePath : undefined;
      for (const client of targets) {
        const res = patchMcpClient({
          client,
          profile: options.profile,
          modules: options.modules,
          mandatePath: customMandateFlag,
          backupManifestPath: DEFAULT_BACKUP_MANIFEST_PATH,
        });
        console.log(`✓ ${client.label}: ${res.action} "${res.serverKey}" in ${res.configPath}`);
      }
    }
  }

  // 4. Concise OKX credentials reminder (only if missing)
  const okxProfiles = detectOkxProfiles();
  if (okxProfiles.length === 0) {
    console.log('\nNote: ~/.okx/config.toml not found yet. Configure your local OKX API keys via `okx config init` (keys never leave your machine).');
  }

  console.log('\nRestart your MCP client(s) to activate A2M pre-trade protection.');
  console.log('Revert anytime: npx @a2m-protocol/okx-guard uninstall\n');
}
