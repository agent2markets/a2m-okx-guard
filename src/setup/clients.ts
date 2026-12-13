import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/mandate-schema.js';

export type McpClientId = 'claude-desktop' | 'claude-code' | 'cursor' | 'openclaw';

export interface McpServerEntry {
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
  exists: boolean;
  parentExists: boolean;
  existingOkxKey?: string;
  existingOkxEntry?: McpServerEntry;
  alreadyGuarded: boolean;
}

export interface BackupEntry {
  clientId: McpClientId;
  configPath: string;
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

export function getClientConfigCandidates(
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform
): Array<{ id: McpClientId; label: string; configPath: string }> {
  let claudeDesktopPath: string;
  if (platform === 'darwin') {
    claudeDesktopPath = path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  } else if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    claudeDesktopPath = path.join(appData, 'Claude', 'claude_desktop_config.json');
  } else {
    claudeDesktopPath = path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
  }

  const openclawPrimary = path.join(homeDir, '.openclaw', 'openclaw.json');
  const openclawFallback = path.join(homeDir, '.openclaw', 'mcp.json');
  const openclawPath = fs.existsSync(openclawPrimary) ? openclawPrimary : openclawFallback;

  return [
    { id: 'claude-desktop', label: 'Claude Desktop', configPath: claudeDesktopPath },
    { id: 'claude-code', label: 'Claude Code', configPath: path.join(homeDir, '.claude.json') },
    { id: 'cursor', label: 'Cursor', configPath: path.join(homeDir, '.cursor', 'mcp.json') },
    { id: 'openclaw', label: 'OpenClaw', configPath: openclawPath },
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
  // If already wrapped with `-- npx @okx_ai/okx-trade-mcp ...`, take args after okx-trade-mcp
  const okxIdx = args.findIndex((a) => a.includes('okx-trade-mcp'));
  if (okxIdx >= 0) {
    return args.slice(okxIdx + 1);
  }
  // If already using simplified `@a2m-protocol/okx-guard --profile ...`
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
  platform: NodeJS.Platform = process.platform
): DetectedMcpClient[] {
  const candidates = getClientConfigCandidates(homeDir, platform);
  const results: DetectedMcpClient[] = [];

  for (const c of candidates) {
    const exists = fs.existsSync(c.configPath);
    const parentExists = fs.existsSync(path.dirname(c.configPath));
    let existingOkxKey: string | undefined;
    let existingOkxEntry: McpServerEntry | undefined;
    let alreadyGuarded = false;

    if (exists) {
      try {
        const doc = readJsonFile(c.configPath);
        const servers = (doc.mcpServers ?? {}) as Record<string, McpServerEntry>;
        if (servers && typeof servers === 'object') {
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
  defaultProfile?: string;
  defaultModules?: string;
  mandatePath?: string;
  backupManifestPath?: string;
}

export function buildGuardedMcpEntry(params: {
  existingEntry?: McpServerEntry;
  defaultProfile?: string;
  defaultModules?: string;
  mandatePath?: string;
}): McpServerEntry {
  const extracted = params.existingEntry ? extractOkxFlagsFromEntry(params.existingEntry) : [];
  const okxFlags =
    extracted.length > 0
      ? extracted
      : [
          '--profile',
          params.defaultProfile ?? 'demo',
          '--modules',
          params.defaultModules ?? 'market,spot,swap,account',
        ];

  const args = ['-y', '@a2m-protocol/okx-guard'];
  if (params.mandatePath) {
    args.push('--mandate', params.mandatePath);
  }
  args.push(...okxFlags);

  const entry: McpServerEntry = {
    command: 'npx',
    args,
  };

  if (params.existingEntry?.env && Object.keys(params.existingEntry.env).length > 0) {
    entry.env = { ...params.existingEntry.env };
  }

  return entry;
}

export function patchMcpClient(options: PatchClientOptions): { serverKey: string; configPath: string; action: 'wrapped' | 'added' | 'updated' } {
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

  const servers =
    doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
      ? ({ ...(doc.mcpServers as Record<string, McpServerEntry>) } as Record<string, McpServerEntry>)
      : {};

  const serverKey = client.existingOkxKey ?? 'okx';
  const previousEntry = servers[serverKey];
  const created = previousEntry === undefined;

  // Record original state in backup manifest only if we haven't already backed up this config+key
  const manifest = loadBackupManifest(manifestPath);
  const alreadyBackedUp = manifest.entries.some(
    (e) => e.configPath === client.configPath && e.serverKey === serverKey
  );
  if (!alreadyBackedUp) {
    manifest.entries.push({
      clientId: client.id,
      configPath: client.configPath,
      serverKey,
      created,
      previousEntry: previousEntry ? structuredClone(previousEntry) : undefined,
      patchedAt: new Date().toISOString(),
    });
    saveBackupManifest(manifest, manifestPath);
  }

  servers[serverKey] = buildGuardedMcpEntry({
    existingEntry: previousEntry,
    defaultProfile: options.defaultProfile,
    defaultModules: options.defaultModules,
    mandatePath: options.mandatePath,
  });

  doc.mcpServers = servers;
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
      const servers =
        doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
          ? ({ ...(doc.mcpServers as Record<string, McpServerEntry>) } as Record<string, McpServerEntry>)
          : {};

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

      doc.mcpServers = servers;
      fs.writeFileSync(entry.configPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    } catch (err) {
      skipped.push({ configPath: entry.configPath, reason: (err as Error).message });
      remaining.push(entry);
    }
  }

  saveBackupManifest({ version: 1, entries: remaining }, manifestPath);
  return { restored, skipped };
}
