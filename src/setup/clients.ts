import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/mandate-schema.js';

export type McpClientId =
  | 'claude-desktop'
  | 'claude-code'
  | 'cursor'
  | 'windsurf'
  | 'vscode'
  | 'openclaw';

export const ALL_CLIENT_IDS: readonly McpClientId[] = [
  'claude-desktop',
  'claude-code',
  'cursor',
  'windsurf',
  'vscode',
  'openclaw',
] as const;

export interface McpServerEntry {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  [key: string]: unknown;
}

export interface DetectedMcpClient {
  id: McpClientId;
  label: string;
  configPath: string;
  serversKeyPath: ['mcpServers'] | ['mcp', 'servers'];
  exists: boolean;
  parentExists: boolean;
  existingOkxKey?: string;
  existingOkxEntry?: McpServerEntry;
  alreadyGuarded: boolean;
}

export interface BackupEntry {
  clientId: McpClientId;
  configPath: string;
  serversKeyPath?: ['mcpServers'] | ['mcp', 'servers'];
  serverKey: string;
  created: boolean;
  previousEntry?: McpServerEntry;
  patchedAt: string;
}

export interface BackupManifest {
  version: 1;
  entries: BackupEntry[];
}

export const DEFAULT_BACKUP_MANIFEST_PATH = '~/.a2m/setup-backups.json';

function getServersContainer(
  doc: Record<string, unknown>,
  keyPath: ['mcpServers'] | ['mcp', 'servers'],
  create = false
): Record<string, McpServerEntry> | undefined {
  if (keyPath.length === 1) {
    const existing = doc.mcpServers;
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      return existing as Record<string, McpServerEntry>;
    }
    if (!create) return undefined;
    const fresh: Record<string, McpServerEntry> = {};
    doc.mcpServers = fresh;
    return fresh;
  }

  // Nested path: ["mcp", "servers"] (used by OpenClaw openclaw.json)
  let parent = doc.mcp;
  if (!parent || typeof parent !== 'object' || Array.isArray(parent)) {
    if (!create) return undefined;
    parent = {};
    doc.mcp = parent;
  }
  const parentObj = parent as Record<string, unknown>;
  const existing = parentObj.servers;
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    return existing as Record<string, McpServerEntry>;
  }
  if (!create) return undefined;
  const fresh: Record<string, McpServerEntry> = {};
  parentObj.servers = fresh;
  return fresh;
}

export function getClientConfigCandidates(
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  cwd: string = process.cwd()
): Array<{
  id: McpClientId;
  label: string;
  configPath: string;
  serversKeyPath: ['mcpServers'] | ['mcp', 'servers'];
}> {
  let claudeDesktopPath: string;
  if (platform === 'darwin') {
    claudeDesktopPath = path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  } else if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    claudeDesktopPath = path.join(appData, 'Claude', 'claude_desktop_config.json');
  } else {
    claudeDesktopPath = path.join(
      process.env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config'),
      'Claude',
      'claude_desktop_config.json'
    );
  }

  return [
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      configPath: claudeDesktopPath,
      serversKeyPath: ['mcpServers'],
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      configPath: path.join(homeDir, '.claude.json'),
      serversKeyPath: ['mcpServers'],
    },
    {
      id: 'cursor',
      label: 'Cursor',
      configPath: path.join(homeDir, '.cursor', 'mcp.json'),
      serversKeyPath: ['mcpServers'],
    },
    {
      id: 'windsurf',
      label: 'Windsurf',
      configPath: path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
      serversKeyPath: ['mcpServers'],
    },
    {
      id: 'vscode',
      label: 'VS Code',
      configPath: path.join(cwd, '.mcp.json'),
      serversKeyPath: ['mcpServers'],
    },
    {
      id: 'openclaw',
      label: 'OpenClaw',
      configPath: path.join(homeDir, '.openclaw', 'openclaw.json'),
      serversKeyPath: ['mcp', 'servers'],
    },
  ];
}

export function isGuardEntry(entry: McpServerEntry): boolean {
  const joined = [entry.command ?? '', ...(entry.args ?? [])].join(' ');
  return joined.includes('@a2m-protocol/okx-guard') || joined.includes('a2m-okx-guard');
}

export function isOkxTradeMcpEntry(entry: McpServerEntry): boolean {
  const joined = [entry.command ?? '', ...(entry.args ?? [])].join(' ');
  return joined.includes('@okx_ai/okx-trade-mcp') || joined.includes('okx-trade-mcp');
}

export function extractOkxFlagsFromEntry(entry: McpServerEntry): string[] {
  const args = entry.args ?? [];
  // Direct binary invocation: command="okx-trade-mcp", args=["--profile", "demo", ...]
  if ((entry.command ?? '').includes('okx-trade-mcp')) {
    return args.slice();
  }
  // Wrapped via npx: args=["-y", "@okx_ai/okx-trade-mcp", "--profile", "demo", ...]
  const okxIdx = args.findIndex((a) => a.includes('okx-trade-mcp'));
  if (okxIdx >= 0) {
    return args.slice(okxIdx + 1);
  }
  // Already guarded via `@a2m-protocol/okx-guard`
  const guardIdx = args.findIndex((a) => a.includes('okx-guard'));
  if (guardIdx >= 0) {
    const rest = args.slice(guardIdx + 1);
    const stripped: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === 'wrap' || a === '--') continue;
      if (['--mandate', '--endpoint', '--token', '--credentials', '--mode'].includes(a)) {
        i++;
        continue;
      }
      stripped.push(a);
    }
    return stripped;
  }
  return [];
}

function readJsonFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

export function detectMcpClients(
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  cwd: string = process.cwd()
): DetectedMcpClient[] {
  const candidates = getClientConfigCandidates(homeDir, platform, cwd);
  const results: DetectedMcpClient[] = [];

  for (const c of candidates) {
    const exists = fs.existsSync(c.configPath);
    // For project-local vscode (.mcp.json), only treat as auto-detected when .mcp.json already exists.
    const parentExists = c.id === 'vscode' ? exists : fs.existsSync(path.dirname(c.configPath));
    let existingOkxKey: string | undefined;
    let existingOkxEntry: McpServerEntry | undefined;
    let alreadyGuarded = false;

    if (exists) {
      try {
        const doc = readJsonFile(c.configPath);
        const servers = getServersContainer(doc, c.serversKeyPath, false);
        if (servers) {
          for (const [key, entry] of Object.entries(servers)) {
            if (!entry || typeof entry !== 'object') continue;
            if (isGuardEntry(entry)) {
              existingOkxKey = key;
              existingOkxEntry = entry;
              alreadyGuarded = true;
              break;
            }
            if (isOkxTradeMcpEntry(entry)) {
              existingOkxKey = key;
              existingOkxEntry = entry;
              break;
            }
          }
        }
      } catch {
        // Ignore malformed JSON during passive detection; patching will surface error if selected.
      }
    }

    results.push({
      id: c.id,
      label: c.label,
      configPath: c.configPath,
      serversKeyPath: c.serversKeyPath,
      exists,
      parentExists,
      existingOkxKey,
      existingOkxEntry,
      alreadyGuarded,
    });
  }

  return results;
}

export function loadBackupManifest(manifestPath: string = DEFAULT_BACKUP_MANIFEST_PATH): BackupManifest {
  const resolved = expandHome(manifestPath);
  if (!fs.existsSync(resolved)) return { version: 1, entries: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as BackupManifest;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) return parsed;
  } catch {
    // Ignore corrupt manifest
  }
  return { version: 1, entries: [] };
}

export function saveBackupManifest(manifest: BackupManifest, manifestPath: string = DEFAULT_BACKUP_MANIFEST_PATH): void {
  const resolved = expandHome(manifestPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  fs.writeFileSync(resolved, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

export interface PatchClientOptions {
  client: DetectedMcpClient;
  profile?: string;
  modules?: string;
  mandatePath?: string;
  backupManifestPath?: string;
}

/**
 * Aligns with `@okx_ai/okx-trade-mcp`:
 * - When wrapping an existing OKX entry, preserves its exact flags & env.
 * - When adding fresh, only passes `--profile` if explicitly specified (otherwise lets
 *   `okx-trade-mcp` read `default_profile` from `~/.okx/config.toml`), and defaults `--modules` to `all`.
 */
export function buildGuardedMcpEntry(params: {
  clientId?: McpClientId;
  existingEntry?: McpServerEntry;
  profile?: string;
  modules?: string;
  mandatePath?: string;
}): McpServerEntry {
  const extracted = params.existingEntry ? extractOkxFlagsFromEntry(params.existingEntry) : [];
  let okxFlags: string[];
  if (extracted.length > 0 && !params.profile && !params.modules) {
    okxFlags = extracted;
  } else {
    okxFlags = [];
    if (params.profile) {
      okxFlags.push('--profile', params.profile);
    }
    okxFlags.push('--modules', params.modules ?? 'all');
  }

  const args = ['-y', '@a2m-protocol/okx-guard'];
  if (params.mandatePath) {
    args.push('--mandate', params.mandatePath);
  }
  args.push(...okxFlags);

  const entry: McpServerEntry =
    params.clientId === 'vscode'
      ? { type: 'stdio', command: 'npx', args }
      : { command: 'npx', args };

  if (params.existingEntry?.env && Object.keys(params.existingEntry.env).length > 0) {
    entry.env = { ...params.existingEntry.env };
  }

  return entry;
}

export function patchMcpClient(
  options: PatchClientOptions
): { serverKey: string; configPath: string; action: 'wrapped' | 'added' | 'updated' } {
  const { client } = options;
  const manifestPath = options.backupManifestPath ?? DEFAULT_BACKUP_MANIFEST_PATH;

  fs.mkdirSync(path.dirname(client.configPath), { recursive: true });
  const doc = readJsonFile(client.configPath);

  if (client.exists) {
    const bakPath = `${client.configPath}.a2m.bak`;
    if (!fs.existsSync(bakPath)) {
      fs.copyFileSync(client.configPath, bakPath);
    }
  }

  const servers = getServersContainer(doc, client.serversKeyPath, true)!;
  const defaultKey = options.profile ? `okx-trade-mcp-${options.profile}` : 'okx-trade-mcp';
  const serverKey = client.existingOkxKey ?? defaultKey;
  const previousEntry = servers[serverKey];
  const created = previousEntry === undefined;

  const manifest = loadBackupManifest(manifestPath);
  const alreadyBackedUp = manifest.entries.some(
    (e) => e.configPath === client.configPath && e.serverKey === serverKey
  );
  if (!alreadyBackedUp) {
    manifest.entries.push({
      clientId: client.id,
      configPath: client.configPath,
      serversKeyPath: client.serversKeyPath,
      serverKey,
      created,
      previousEntry: previousEntry ? structuredClone(previousEntry) : undefined,
      patchedAt: new Date().toISOString(),
    });
    saveBackupManifest(manifest, manifestPath);
  }

  servers[serverKey] = buildGuardedMcpEntry({
    clientId: client.id,
    existingEntry: previousEntry,
    profile: options.profile,
    modules: options.modules,
    mandatePath: options.mandatePath,
  });

  fs.writeFileSync(client.configPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

  const action = created ? 'added' : client.alreadyGuarded ? 'updated' : 'wrapped';
  return { serverKey, configPath: client.configPath, action };
}

export interface UninstallResult {
  restored: Array<{ clientId: McpClientId; configPath: string; serverKey: string; action: 'restored' | 'removed' }>;
  skipped: Array<{ configPath: string; reason: string }>;
}

export function uninstallMcpClients(manifestPath: string = DEFAULT_BACKUP_MANIFEST_PATH): UninstallResult {
  const manifest = loadBackupManifest(manifestPath);
  const restored: UninstallResult['restored'] = [];
  const skipped: UninstallResult['skipped'] = [];
  const remaining: BackupEntry[] = [];

  for (const entry of manifest.entries) {
    if (!fs.existsSync(entry.configPath)) {
      skipped.push({ configPath: entry.configPath, reason: 'file no longer exists' });
      continue;
    }
    try {
      const doc = readJsonFile(entry.configPath);
      const keyPath: ['mcpServers'] | ['mcp', 'servers'] =
        entry.serversKeyPath ?? (entry.clientId === 'openclaw' ? ['mcp', 'servers'] : ['mcpServers']);
      const servers = getServersContainer(doc, keyPath, false);
      if (servers) {
        if (entry.created) {
          delete servers[entry.serverKey];
          restored.push({
            clientId: entry.clientId,
            configPath: entry.configPath,
            serverKey: entry.serverKey,
            action: 'removed',
          });
        } else if (entry.previousEntry) {
          servers[entry.serverKey] = entry.previousEntry;
          restored.push({
            clientId: entry.clientId,
            configPath: entry.configPath,
            serverKey: entry.serverKey,
            action: 'restored',
          });
        }
      }
      fs.writeFileSync(entry.configPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    } catch (err) {
      skipped.push({ configPath: entry.configPath, reason: (err as Error).message });
      remaining.push(entry);
    }
  }

  saveBackupManifest({ version: 1, entries: remaining }, manifestPath);
  return { restored, skipped };
}
