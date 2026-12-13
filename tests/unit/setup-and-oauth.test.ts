import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { signDecision, type Decision as ProtocolDecision } from '@a2m-protocol/core';
import { loadCredentials, saveCredentials } from '../../src/auth/credentials.js';
import { BearerTokenProvider, loginWithOAuth } from '../../src/auth/oauth.js';
import { parseProxyInvocation, resolveRuntimeMandate } from '../../src/cli-args.js';
import { MandateSchema } from '../../src/config/mandate-schema.js';
import { RemoteGuardEngine } from '../../src/engine/remote-engine.js';
import {
  detectMcpClients,
  patchMcpClient,
  uninstallMcpClients,
} from '../../src/setup/clients.js';
import { detectOkxProfiles } from '../../src/setup/wizard.js';

const tmpDirs: string[] = [];

function mkTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2m-okx-guard-v11-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('OAuth PKCE + DCR login and automatic refresh', () => {
  it('completes discovery, DCR, PKCE, 401 refresh, Ed25519 verify, approval polling, and order_acked reporting', async () => {
    const dir = mkTmpDir();
    const credsPath = path.join(dir, 'credentials.json');

    const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const pubHex = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('hex');
    const keyId = pubHex.slice(0, 16);

    const makeSignedDecision = async (overrides: Partial<ProtocolDecision>) => {
      const base: ProtocolDecision = {
        schema_version: 2,
        key_id: keyId,
        decision_id: 'dec_refreshed_ok',
        intent_id: 'int_1',
        verdict: 'ACCEPT',
        enforcement: 'client_hook',
        tenant_id: 'tnt_test',
        user_id: 'usr_test',
        agent_id: 'agt_test',
        mandate_id: 'mnd_srv_1',
        mandate_version: 1,
        account_id: 'external:agt_test',
        account_key: { venue: 'okx', environment: 'paper', account_ref: 'external:agt_test' },
        client_order_id: 'cl_1',
        instrument: 'BTC-USDT',
        asset_class: 'crypto',
        product_class: 'spot',
        currency: 'USDT',
        side: 'buy',
        qty: '0.001',
        notional: '90',
        order_type: 'limit',
        limit_price: '90000',
        time_in_force: 'gtc',
        trading_session: 'continuous',
        order_class: 'simple',
        reduce_only: false,
        leverage: '1',
        margin_mode: 'cash',
        reference_price: '90000',
        price_collar_bps: 300,
        reserved_notional: '90',
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        ...overrides,
      };
      return await signDecision(base, kp.privateKey);
    };

    const signedAccept = await makeSignedDecision({});
    const signedPending = await makeSignedDecision({
      decision_id: 'dec_pending_1',
      intent_id: 'int_approval_1',
      verdict: 'PENDING_APPROVAL',
      approval_id: 'apr_test_1',
    });
    const signedAfterApproval = await makeSignedDecision({
      decision_id: 'dec_approved_2',
      intent_id: 'int_approval_1',
      verdict: 'ACCEPT',
      client_order_id: 'cl_approved_2',
    });
    const signedTampered = structuredClone(signedAccept);
    signedTampered.decision.decision_id = 'dec_tampered';

    let registeredRedirect = '';
    let issuedCodeChallenge = '';
    let refreshCount = 0;
    let authorizeCalls = 0;
    let approvalPolls = 0;
    const reportedEvents: Array<Record<string, unknown>> = [];
    let serverUrl = '';

    const mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', serverUrl);
      const readBody = async () =>
        await new Promise<string>((resolve) => {
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });

      if (url.pathname === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            resource: `${serverUrl}/mcp`,
            authorization_servers: [`${serverUrl}/api/auth`],
          })
        );
        return;
      }
      if (url.pathname === '/.well-known/oauth-authorization-server/api/auth') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: `${serverUrl}/api/auth`,
            authorization_endpoint: `${serverUrl}/api/auth/oauth2/authorize`,
            token_endpoint: `${serverUrl}/api/auth/oauth2/token`,
            registration_endpoint: `${serverUrl}/api/auth/oauth2/register`,
          })
        );
        return;
      }
      if (url.pathname === '/api/auth/oauth2/register' && req.method === 'POST') {
        const body = JSON.parse(await readBody()) as {
          redirect_uris: string[];
          token_endpoint_auth_method: string;
        };
        expect(body.token_endpoint_auth_method).toBe('none');
        registeredRedirect = body.redirect_uris[0];
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'cli_dyn_test_123' }));
        return;
      }
      if (url.pathname === '/api/auth/oauth2/token' && req.method === 'POST') {
        const params = new URLSearchParams(await readBody());
        const grantType = params.get('grant_type');
        if (grantType === 'authorization_code') {
          const verifier = params.get('code_verifier') ?? '';
          const expectedChallenge = crypto
            .createHash('sha256')
            .update(verifier)
            .digest('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
          expect(expectedChallenge).toBe(issuedCodeChallenge);
          expect(params.get('client_id')).toBe('cli_dyn_test_123');
          expect(params.get('redirect_uri')).toBe(registeredRedirect);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'jwt.initial.token',
              refresh_token: 'rt_initial_1',
              expires_in: 3600,
            })
          );
          return;
        }
        if (grantType === 'refresh_token') {
          refreshCount++;
          expect(params.get('refresh_token')).toBe('rt_initial_1');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'jwt.refreshed.token',
              refresh_token: 'rt_rotated_2',
              expires_in: 3600,
            })
          );
          return;
        }
      }
      if (url.pathname === '/v2/trust/keys' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [{ key_id: keyId, algorithm: 'Ed25519', public_key: pubHex }] }));
        return;
      }
      if (url.pathname === '/v2/finn/authorize' && req.method === 'POST') {
        authorizeCalls++;
        if (req.headers.authorization === 'Bearer jwt.initial.token') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'token expired' } }));
          return;
        }
        expect(req.headers.authorization).toBe('Bearer jwt.refreshed.token');
        const body = JSON.parse(await readBody()) as { intent: { intent_id: string } };
        res.writeHead(200, { 'content-type': 'application/json' });
        if (body.intent.intent_id === 'int_approval_1') {
          res.end(JSON.stringify({ status: 'pending_approval', decision: signedPending }));
          return;
        }
        if (body.intent.intent_id === 'int_tampered') {
          res.end(JSON.stringify({ status: 'approved', decision: signedTampered }));
          return;
        }
        res.end(JSON.stringify({ status: 'approved', decision: signedAccept }));
        return;
      }
      if (url.pathname === '/v2/finn/approvals/apr_test_1' && req.method === 'GET') {
        approvalPolls++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            approval: {
              id: 'apr_test_1',
              tenant_id: 'tnt_test',
              agent_id: 'agt_test',
              status: approvalPolls >= 2 ? 'approved' : 'pending',
              decision_id: approvalPolls >= 2 ? 'dec_approved_2' : 'dec_pending_1',
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
          })
        );
        return;
      }
      if (url.pathname === '/v2/finn/decisions/dec_approved_2' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ decision: signedAfterApproval }));
        return;
      }
      if (url.pathname === '/v2/finn/execution-reports' && req.method === 'POST') {
        const body = JSON.parse(await readBody()) as Record<string, unknown>;
        reportedEvents.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, event_id: body.event_id }));
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockServer.address() as AddressInfo).port;
    serverUrl = `http://127.0.0.1:${port}`;

    try {
      const creds = await loginWithOAuth({
        endpoint: serverUrl,
        credentialsPath: credsPath,
        openBrowser: false,
        onAuthorizeUrl: (authorizeUrl) => {
          const parsed = new URL(authorizeUrl);
          issuedCodeChallenge = parsed.searchParams.get('code_challenge') ?? '';
          const redirectUri = parsed.searchParams.get('redirect_uri')!;
          const state = parsed.searchParams.get('state')!;
          void fetch(`${redirectUri}?code=auth_code_xyz&state=${encodeURIComponent(state)}`);
        },
      });

      expect(creds.auth_mode).toBe('oauth');
      expect(creds.access_token).toBe('jwt.initial.token');
      expect(creds.refresh_token).toBe('rt_initial_1');
      expect(loadCredentials(credsPath)?.client_id).toBe('cli_dyn_test_123');

      const auditPath = path.join(dir, 'audit.jsonl');
      const mandate = MandateSchema.parse({
        mandate_id: 'mnd_test',
        mode: 'control_plane',
        control_plane: {
          endpoint: serverUrl,
          credentials_path: credsPath,
        },
        audit: {
          path: auditPath,
          ledger_path: path.join(dir, 'ledger.db'),
          signing_key_path: path.join(dir, 'ed25519.key'),
          kill_switch_path: path.join(dir, 'KILL_SWITCH'),
        },
      });

      const engine = new RemoteGuardEngine({ mandate, pollIntervalMs: 10 });
      const baseIntent = {
        intent_id: 'int_1',
        tool_name: 'spot_place_order',
        category: 'spot' as const,
        instrument: 'BTC-USDT',
        side: 'buy' as const,
        order_type: 'limit' as const,
        qty: 0.001,
        limit_price: 90000,
        notional_usd: 90,
        raw_args: {},
      };
      const baseSnapshot = {
        captured_at: new Date().toISOString(),
        reference_price: 90000,
        positions: [],
        open_orders: [],
        source: 'downstream_mcp' as const,
      };

      // 1. 401 triggers refresh + retry, verifies real Ed25519 signature, reports order_acked + preserves server_signed_decision
      const result = await engine.authorize({
        classification: { toolName: 'spot_place_order', action: 'WRITE_ORDER', category: 'spot' },
        intent: baseIntent,
        snapshot: baseSnapshot,
      });

      expect(result.allowed).toBe(true);
      expect(refreshCount).toBe(1);
      expect(authorizeCalls).toBe(2);
      expect(loadCredentials(credsPath)?.access_token).toBe('jwt.refreshed.token');
      expect(loadCredentials(credsPath)?.refresh_token).toBe('rt_rotated_2');

      await engine.recordOutcome({
        intent: baseIntent,
        snapshot: baseSnapshot,
        signedDecision: result.signedDecision,
        receipt: { forwarded: true, ok: true, venue_order_id: 'okx_ord_99', executed_at: new Date().toISOString() },
      });

      expect(reportedEvents).toHaveLength(1);
      expect(reportedEvents[0].type).toBe('order_acked');
      expect(reportedEvents[0].venue_ts).toBeTruthy();
      expect(reportedEvents[0].received_at).toBeTruthy();
      expect(reportedEvents[0].occurred_at).toBeUndefined();

      const auditEntry = JSON.parse(fs.readFileSync(auditPath, 'utf8').trim().split('\n')[0]);
      expect(auditEntry.server_signed_decision.signature).toBe(signedAccept.signature);

      // 2. Tampered server signature fails closed with A2M_INVALID_SIGNATURE
      const tamperedRes = await engine.authorize({
        classification: { toolName: 'spot_place_order', action: 'WRITE_ORDER', category: 'spot' },
        intent: { ...baseIntent, intent_id: 'int_tampered' },
        snapshot: baseSnapshot,
      });
      expect(tamperedRes.allowed).toBe(false);
      expect(tamperedRes.signedDecision.decision.code).toBe('A2M_INVALID_SIGNATURE');

      // 3. PENDING_APPROVAL polls GET /v2/finn/approvals/{id} -> GET /v2/finn/decisions/{new_id}
      const approvedRes = await engine.authorize({
        classification: { toolName: 'spot_place_order', action: 'WRITE_ORDER', category: 'spot' },
        intent: { ...baseIntent, intent_id: 'int_approval_1' },
        snapshot: baseSnapshot,
      });
      expect(approvedRes.allowed).toBe(true);
      expect(approvalPolls).toBe(2);
      expect(approvedRes.signedDecision.decision.decision_id).toBe('dec_approved_2');
      expect(approvedRes.signedDecision.decision.client_order_id).toBe('cl_approved_2');

      // 4. BearerTokenProvider proactively refreshes near-expiry tokens
      saveCredentials(
        {
          ...loadCredentials(credsPath)!,
          refresh_token: 'rt_initial_1',
          expires_at: Date.now() + 5_000,
        },
        credsPath
      );
      const provider = new BearerTokenProvider({ credentialsPath: credsPath });
      const freshToken = await provider.getToken();
      expect(freshToken).toBe('jwt.refreshed.token');
      expect(refreshCount).toBe(2);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });
});

describe('MCP client auto-detection, wrapping, and lossless uninstall', () => {
  it('wraps existing okx-trade-mcp preserving flags and env, adds new clients, and restores cleanly', () => {
    const fakeHome = mkTmpDir();
    const manifestPath = path.join(fakeHome, '.a2m', 'setup-backups.json');

    // Seed Cursor with an existing okx-trade-mcp entry + unrelated server
    const cursorDir = path.join(fakeHome, '.cursor');
    fs.mkdirSync(cursorDir, { recursive: true });
    const cursorPath = path.join(cursorDir, 'mcp.json');
    const originalCursor = {
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        'okx-trade': {
          command: 'npx',
          args: ['-y', '@okx_ai/okx-trade-mcp', '--profile', 'live', '--modules', 'market,spot'],
          env: { OKX_DEMO: '0' },
        },
      },
    };
    fs.writeFileSync(cursorPath, JSON.stringify(originalCursor, null, 2));

    // Seed Claude Code (~/.claude.json) without an existing OKX entry
    const claudeCodePath = path.join(fakeHome, '.claude.json');
    fs.writeFileSync(claudeCodePath, JSON.stringify({ mcpServers: {} }, null, 2));

    // Seed OpenClaw (~/.openclaw/openclaw.json) using its strict nested mcp.servers schema
    const openclawDir = path.join(fakeHome, '.openclaw');
    fs.mkdirSync(openclawDir, { recursive: true });
    const openclawPath = path.join(openclawDir, 'openclaw.json');
    const originalOpenclaw = { agents: {}, gateway: {}, meta: { lastTouchedVersion: '2026.5.20' } };
    fs.writeFileSync(openclawPath, JSON.stringify(originalOpenclaw, null, 2));

    // Seed ~/.okx/config.toml to test profile name detection
    fs.mkdirSync(path.join(fakeHome, '.okx'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.okx', 'config.toml'),
      '[profiles.demo]\napi_key = "not-read"\n[profiles.live]\napi_key = "not-read"\n'
    );
    expect(detectOkxProfiles(fakeHome)).toEqual(['demo', 'live']);

    const detected = detectMcpClients(fakeHome, 'darwin');
    const cursor = detected.find((c) => c.id === 'cursor')!;
    const claudeCode = detected.find((c) => c.id === 'claude-code')!;
    const openclaw = detected.find((c) => c.id === 'openclaw')!;

    expect(cursor.existingOkxKey).toBe('okx-trade');
    expect(cursor.alreadyGuarded).toBe(false);
    expect(claudeCode.exists).toBe(true);
    expect(claudeCode.existingOkxKey).toBeUndefined();
    expect(openclaw.serversKeyPath).toEqual(['mcp', 'servers']);

    // Patch all three clients (no --profile passed to claudeCode/openclaw -> respects OKX default_profile)
    const r1 = patchMcpClient({ client: cursor, backupManifestPath: manifestPath });
    const r2 = patchMcpClient({ client: claudeCode, backupManifestPath: manifestPath });
    const r3 = patchMcpClient({ client: openclaw, backupManifestPath: manifestPath });
    expect(r1.action).toBe('wrapped');
    expect(r2.action).toBe('added');
    expect(r3.action).toBe('added');

    const patchedCursor = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    expect(patchedCursor.mcpServers.github).toEqual(originalCursor.mcpServers.github);
    expect(patchedCursor.mcpServers['okx-trade']).toEqual({
      command: 'npx',
      args: ['-y', '@a2m-protocol/okx-guard', '--profile', 'live', '--modules', 'market,spot'],
      env: { OKX_DEMO: '0' },
    });

    const patchedClaude = JSON.parse(fs.readFileSync(claudeCodePath, 'utf8'));
    expect(patchedClaude.mcpServers['okx-trade-mcp']).toEqual({
      command: 'npx',
      args: ['-y', '@a2m-protocol/okx-guard', '--modules', 'all'],
    });

    const patchedOpenclaw = JSON.parse(fs.readFileSync(openclawPath, 'utf8'));
    expect(patchedOpenclaw.mcpServers).toBeUndefined();
    expect(patchedOpenclaw.mcp.servers['okx-trade-mcp']).toEqual({
      command: 'npx',
      args: ['-y', '@a2m-protocol/okx-guard', '--modules', 'all'],
    });

    // Uninstall must restore exact original Cursor entry and remove added entries in Claude Code & OpenClaw
    const uninstalled = uninstallMcpClients(manifestPath);
    expect(uninstalled.restored).toHaveLength(3);
    expect(JSON.parse(fs.readFileSync(cursorPath, 'utf8'))).toEqual(originalCursor);
    expect(JSON.parse(fs.readFileSync(claudeCodePath, 'utf8'))).toEqual({ mcpServers: {} });
    expect(JSON.parse(fs.readFileSync(openclawPath, 'utf8')).mcp.servers).toEqual({});
  });
});

describe('Simplified passthrough CLI invocation & runtime mandate resolution', () => {
  it('forwards OKX flags directly to @okx_ai/okx-trade-mcp while preserving wrap compatibility', () => {
    const direct = parseProxyInvocation(['--profile', 'demo', '--modules', 'market,spot']);
    expect(direct.downstreamCommand).toBe('npx');
    expect(direct.downstreamArgs).toEqual([
      '-y',
      '@okx_ai/okx-trade-mcp',
      '--profile',
      'demo',
      '--modules',
      'market,spot',
    ]);

    const mixed = parseProxyInvocation(['--mandate', '/tmp/m.yaml', '--profile', 'live']);
    expect(mixed.mandatePath).toBe('/tmp/m.yaml');
    expect(mixed.downstreamCommand).toBe('npx');
    expect(mixed.downstreamArgs).toEqual(['-y', '@okx_ai/okx-trade-mcp', '--profile', 'live']);

    const legacyWrap = parseProxyInvocation([
      'wrap',
      '--endpoint',
      'https://api.finaiway.com',
      '--token',
      'tok_123',
      '--',
      'node',
      'custom.js',
      '--demo',
    ]);
    expect(legacyWrap.endpoint).toBe('https://api.finaiway.com');
    expect(legacyWrap.token).toBe('tok_123');
    expect(legacyWrap.downstreamCommand).toBe('node');
    expect(legacyWrap.downstreamArgs).toEqual(['custom.js', '--demo']);
  });

  it('auto-resolves control_plane mandate from ~/.a2m/credentials.json when no mandate.yaml exists', () => {
    const dir = mkTmpDir();
    const credsPath = path.join(dir, 'credentials.json');
    saveCredentials(
      {
        endpoint: 'https://api.finaiway.com',
        auth_mode: 'oauth',
        access_token: 'jwt.a.b',
        updated_at: new Date().toISOString(),
      },
      credsPath
    );

    const mandate = resolveRuntimeMandate({
      credentialsPath: credsPath,
      defaultMandatePath: path.join(dir, 'nonexistent.yaml'),
      env: {},
    });
    expect(mandate.mode).toBe('control_plane');
    expect(mandate.control_plane?.endpoint).toBe('https://api.finaiway.com');
    expect(mandate.control_plane?.credentials_path).toBe(credsPath);
  });
});
