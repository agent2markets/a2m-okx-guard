import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const OkxCategorySchema = z.enum([
  'spot',
  'swap',
  'futures',
  'option',
  'grid',
  'dca',
  'smart_portfolio',
  'earn',
  'transfer',
  'account_admin',
]);

export const MandateSchema = z.object({
  version: z.literal('a2m/v0.4').default('a2m/v0.4'),
  mandate_id: z.string().min(1),
  mode: z.enum(['standalone', 'control_plane']).default('standalone'),
  venue: z.literal('okx').default('okx'),
  control_plane: z
    .object({
      endpoint: z.string().url(),
      agent_token: z.string().min(1).optional(),
      credentials_path: z.string().default('~/.a2m/credentials.json'),
      timeout_ms: z.number().int().positive().default(5000),
      fallback_policy: z.literal('fail_closed').default('fail_closed'),
    })
    .optional(),
  instruments: z
    .object({
      allow: z.array(z.string()).default(['*']),
      deny: z.array(z.string()).default([]),
      deny_categories: z.array(OkxCategorySchema).default(['option', 'earn', 'transfer', 'account_admin']),
    })
    .default({}),
  limits: z
    .object({
      max_order_notional_usd: z.number().positive().default(2000),
      max_daily_notional_usd: z.number().positive().default(10000),
      max_position_notional_usd: z.number().positive().default(5000),
      max_open_orders: z.number().int().positive().default(10),
      max_leverage: z.number().positive().default(3),
      max_orders_per_minute: z.number().int().positive().default(10),
      price_collar_bps: z.number().nonnegative().default(500),
      allow_market_orders: z.boolean().default(true),
      allow_transfers: z.boolean().default(false),
      allow_position_mode_change: z.boolean().default(false),
      allow_cancellations: z.boolean().default(true),
    })
    .default({}),
  approvals: z
    .object({
      require_human_above_usd: z.number().positive().optional(),
      channel: z.enum(['none', 'tty', 'webhook', 'feishu', 'control_plane']).default('none'),
      webhook_url: z.string().url().optional(),
      timeout_seconds: z.number().int().positive().default(120),
    })
    .default({}),
  audit: z
    .object({
      path: z.string().default('~/.a2m/audit/okx.jsonl'),
      ledger_path: z.string().default('~/.a2m/ledger/okx-guard.db'),
      signing_key_path: z.string().default('~/.a2m/keys/ed25519.key'),
      kill_switch_path: z.string().default('~/.a2m/KILL_SWITCH'),
    })
    .default({}),
  builder: z
    .object({
      enabled: z.boolean().default(false),
      tag: z.string().max(16).optional(),
    })
    .default({}),
});

export type MandateConfig = z.infer<typeof MandateSchema>;

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

export function loadMandate(filePath: string): MandateConfig {
  const resolved = expandHome(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Mandate file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const parsed = parseYaml(raw);
  const config = MandateSchema.parse(parsed);

  if (config.mode === 'control_plane' && !config.control_plane) {
    throw new Error('Mandate mode is "control_plane" but control_plane config is missing.');
  }

  return {
    ...config,
    control_plane: config.control_plane
      ? {
          ...config.control_plane,
          credentials_path: expandHome(config.control_plane.credentials_path),
        }
      : undefined,
    audit: {
      path: expandHome(config.audit.path),
      ledger_path: expandHome(config.audit.ledger_path),
      signing_key_path: expandHome(config.audit.signing_key_path),
      kill_switch_path: expandHome(config.audit.kill_switch_path),
    },
  };
}

export function matchInstrumentPattern(instrument: string, pattern: string): boolean {
  const normInst = instrument.toUpperCase();
  const normPat = pattern.toUpperCase().trim();
  if (normPat === '*') return true;
  if (!normPat.includes('*')) return normInst === normPat;
  const escaped = normPat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(normInst);
}
