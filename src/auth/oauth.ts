import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_A2M_ENDPOINT,
  DEFAULT_CREDENTIALS_PATH,
  loadCredentials,
  saveCredentials,
  type StoredCredentials,
} from './credentials.js';

export interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
}

export interface OAuthLoginOptions {
  endpoint?: string;
  credentialsPath?: string;
  timeoutMs?: number;
  openBrowser?: boolean;
  onAuthorizeUrl?: (url: string) => void;
  fetchImpl?: typeof fetch;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

export async function discoverOAuthEndpoints(
  endpoint: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ resource: string; as: AuthorizationServerMetadata }> {
  const base = endpoint.replace(/\/+$/, '');
  let resource = `${base}/mcp`;
  let issuer = 'https://auth.agent2markets.com/api/auth';

  try {
    const prRes = await fetchImpl(`${base}/.well-known/oauth-protected-resource`, {
      headers: { accept: 'application/json' },
    });
    if (prRes.ok) {
      const pr = (await prRes.json()) as ProtectedResourceMetadata;
      if (pr.resource) resource = pr.resource;
      if (Array.isArray(pr.authorization_servers) && pr.authorization_servers[0]) {
        issuer = pr.authorization_servers[0].replace(/\/+$/, '');
      }
    }
  } catch {
    // Fall back to default FinaiWay / Better Auth discovery URLs.
  }

  const parsedIssuer = new URL(issuer);
  const issuerPath = parsedIssuer.pathname.replace(/\/+$/, '');
  const candidates = [
    `${parsedIssuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
    `${issuer}/.well-known/openid-configuration`,
    `${issuer}/.well-known/oauth-authorization-server`,
  ];

  for (const url of candidates) {
    try {
      const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
      if (!res.ok) continue;
      const meta = (await res.json()) as Partial<AuthorizationServerMetadata>;
      if (meta.authorization_endpoint && meta.token_endpoint) {
        return {
          resource,
          as: {
            issuer: (meta.issuer ?? issuer).replace(/\/+$/, ''),
            authorization_endpoint: meta.authorization_endpoint,
            token_endpoint: meta.token_endpoint,
            registration_endpoint: meta.registration_endpoint,
          },
        };
      }
    } catch {
      continue;
    }
  }

  throw new Error(`Could not discover OAuth metadata from ${issuer}`);
}

export async function registerPublicClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const res = await fetchImpl(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'A2M OKX Guard CLI',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`OAuth dynamic client registration failed (${res.status}): ${text}`);
  }
  const data = (await res.json()) as { client_id?: string };
  if (!data.client_id) {
    throw new Error('OAuth dynamic client registration response missing client_id');
  }
  return data.client_id;
}

export function openUrlInBrowser(url: string): boolean {
  try {
    let cmd: string;
    let args: string[];
    if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (process.platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const CALLBACK_SUCCESS_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>A2M OKX Guard — Signed In</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#111;text-align:center}h1{font-size:22px;margin-bottom:8px}p{color:#555;line-height:1.5}</style>
</head>
<body><h1>Signed in to A2M</h1><p>Your OKX Guard CLI is now connected. You can close this tab and return to your terminal.</p></body>
</html>`;

export async function loginWithOAuth(options: OAuthLoginOptions = {}): Promise<StoredCredentials> {
  const endpoint = (options.endpoint ?? DEFAULT_A2M_ENDPOINT).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 180_000;

  const { resource, as } = await discoverOAuthEndpoints(endpoint, fetchImpl);
  if (!as.registration_endpoint) {
    throw new Error(`Authorization server ${as.issuer} does not expose registration_endpoint`);
  }

  const state = base64Url(crypto.randomBytes(24));
  const { codeVerifier, codeChallenge } = createPkcePair();

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const errParam = reqUrl.searchParams.get('error');
    const errDesc = reqUrl.searchParams.get('error_description');
    if (errParam) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end(`Authorization failed: ${errParam}${errDesc ? ` (${errDesc})` : ''}`);
      rejectCode(new Error(`OAuth authorization failed: ${errParam}${errDesc ? `: ${errDesc}` : ''}`));
      return;
    }
    const returnedState = reqUrl.searchParams.get('state');
    const code = reqUrl.searchParams.get('code');
    if (!code || returnedState !== state) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Invalid OAuth callback state or missing authorization code.');
      rejectCode(new Error('Invalid OAuth callback state or missing code'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(CALLBACK_SUCCESS_HTML);
    resolveCode(code);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const { port } = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    const clientId = await registerPublicClient(as.registration_endpoint, redirectUri, fetchImpl);

    const authUrl = new URL(as.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', 'openid profile email offline_access');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', resource);

    const authorizeUrlStr = authUrl.toString();
    options.onAuthorizeUrl?.(authorizeUrlStr);
    if (options.openBrowser !== false) {
      openUrlInBrowser(authorizeUrlStr);
    }

    const timer = setTimeout(() => {
      rejectCode(new Error(`Timed out waiting for browser login (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    let code: string;
    try {
      code = await codePromise;
    } finally {
      clearTimeout(timer);
    }

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier,
      resource,
    });

    const tokenRes = await fetchImpl(as.token_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    });
    if (!tokenRes.ok) {
      const text = await tokenRes.text().catch(() => '');
      throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${text}`);
    }
    const tokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!tokens.access_token) {
      throw new Error('OAuth token response missing access_token');
    }

    const expiresAt = tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : Date.now() + 3600 * 1000;
    const creds: StoredCredentials = {
      endpoint,
      auth_mode: 'oauth',
      issuer: as.issuer,
      resource,
      client_id: clientId,
      token_endpoint: as.token_endpoint,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: expiresAt,
      updated_at: new Date().toISOString(),
    };

    saveCredentials(creds, options.credentialsPath ?? DEFAULT_CREDENTIALS_PATH);
    return creds;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export async function refreshStoredOAuthToken(
  creds: StoredCredentials,
  credentialsPath: string = DEFAULT_CREDENTIALS_PATH,
  fetchImpl: typeof fetch = fetch
): Promise<StoredCredentials> {
  if (creds.auth_mode !== 'oauth' || !creds.refresh_token || !creds.token_endpoint || !creds.client_id) {
    throw new Error('Stored credentials do not support OAuth refresh; run `npx @a2m-protocol/okx-guard login`');
  }

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: creds.refresh_token,
    client_id: creds.client_id,
  });
  if (creds.resource) {
    form.set('resource', creds.resource);
  }

  const res = await fetchImpl(creds.token_endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: form.toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`OAuth token refresh failed (${res.status}): ${text}`);
  }
  const tokens = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) {
    throw new Error('OAuth refresh response missing access_token');
  }

  const updated: StoredCredentials = {
    ...creds,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? creds.refresh_token,
    expires_at: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : Date.now() + 3600 * 1000,
    updated_at: new Date().toISOString(),
  };
  saveCredentials(updated, credentialsPath);
  return updated;
}

export class BearerTokenProvider {
  private readonly staticToken?: string;
  private readonly credentialsPath: string;
  private readonly fetchImpl: typeof fetch;
  private inFlightRefresh: Promise<StoredCredentials> | null = null;

  constructor(params: {
    staticToken?: string;
    credentialsPath?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.staticToken = params.staticToken?.trim() || undefined;
    this.credentialsPath = params.credentialsPath ?? DEFAULT_CREDENTIALS_PATH;
    this.fetchImpl = params.fetchImpl ?? fetch;
  }

  async getToken(forceRefresh = false): Promise<string> {
    if (this.staticToken) return this.staticToken;

    const creds = loadCredentials(this.credentialsPath);
    if (!creds) {
      throw new Error(
        `No A2M credentials found at ${this.credentialsPath}. Run "npx @a2m-protocol/okx-guard setup" or pass --token.`
      );
    }

    if (creds.auth_mode === 'token' && creds.agent_token) {
      return creds.agent_token;
    }

    const now = Date.now();
    const expiringSoon = !creds.expires_at || creds.expires_at - now <= 60_000;
    if (!forceRefresh && !expiringSoon && creds.access_token) {
      return creds.access_token;
    }

    if (!creds.refresh_token) {
      if (!forceRefresh && creds.access_token) return creds.access_token;
      throw new Error('A2M OAuth session expired and no refresh_token is stored. Run "npx @a2m-protocol/okx-guard login".');
    }

    if (!this.inFlightRefresh) {
      this.inFlightRefresh = refreshStoredOAuthToken(creds, this.credentialsPath, this.fetchImpl).finally(() => {
        this.inFlightRefresh = null;
      });
    }
    const refreshed = await this.inFlightRefresh;
    if (!refreshed.access_token) {
      throw new Error('OAuth refresh succeeded without access_token');
    }
    return refreshed.access_token;
  }

  canRefresh(): boolean {
    if (this.staticToken) return false;
    const creds = loadCredentials(this.credentialsPath);
    return Boolean(creds?.auth_mode === 'oauth' && creds.refresh_token);
  }
}
