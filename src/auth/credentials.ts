import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { expandHome } from '../config/mandate-schema.js';

export const DEFAULT_CREDENTIALS_PATH = '~/.a2m/credentials.json';
export const DEFAULT_A2M_ENDPOINT = 'https://api.finaiway.com';

export const StoredCredentialsSchema = z.object({
  endpoint: z.string().url(),
  auth_mode: z.enum(['oauth', 'token']),
  issuer: z.string().url().optional(),
  resource: z.string().url().optional(),
  client_id: z.string().min(1).optional(),
  token_endpoint: z.string().url().optional(),
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
  expires_at: z.number().int().positive().optional(),
  agent_token: z.string().min(1).optional(),
  updated_at: z.string(),
});

export type StoredCredentials = z.infer<typeof StoredCredentialsSchema>;

export function loadCredentials(filePath: string = DEFAULT_CREDENTIALS_PATH): StoredCredentials | null {
  const resolved = expandHome(filePath);
  if (!fs.existsSync(resolved)) return null;
  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    const parsed = JSON.parse(raw);
    return StoredCredentialsSchema.parse(parsed);
  } catch {
    return null;
  }
}

export function saveCredentials(creds: StoredCredentials, filePath: string = DEFAULT_CREDENTIALS_PATH): string {
  const resolved = expandHome(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const tmpPath = `${resolved}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, resolved);
  try {
    fs.chmodSync(resolved, 0o600);
  } catch {
    // Ignore chmod errors on platforms that do not support POSIX modes.
  }
  return resolved;
}

export function deleteCredentials(filePath: string = DEFAULT_CREDENTIALS_PATH): boolean {
  const resolved = expandHome(filePath);
  if (!fs.existsSync(resolved)) return false;
  fs.unlinkSync(resolved);
  return true;
}
