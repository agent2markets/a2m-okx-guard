import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyAuditLog } from '../../src/trust/verifier.js';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('MCP stdio proxy end-to-end integration', () => {
  it('wraps a mock OKX MCP server, passes reads, blocks unsafe writes, executes valid writes, and verifies audit log', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2m-okx-e2e-'));
    tmpDirs.push(dir);

    const mockServerPath = path.join(dir, 'mock-okx-mcp.mjs');
    const orderLogPath = path.join(dir, 'executed-orders.jsonl');
    const auditPath = path.join(dir, 'audit.jsonl');
    const mandatePath = path.join(dir, 'mandate.yaml');

    const sdkServerUrl = pathToFileURL(path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js')).href;
    const sdkStdioUrl = pathToFileURL(path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')).href;
    const sdkTypesUrl = pathToFileURL(path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/types.js')).href;

    // Minimal compliant MCP stdio server emulating @okx_ai/okx-trade-mcp tool surface
    fs.writeFileSync(
      mockServerPath,
      `import fs from 'node:fs';
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};

const server = new Server({ name: 'mock-okx-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
const tools = [
  { name: 'market_get_ticker', description: 'ticker', inputSchema: { type: 'object', properties: { instId: { type: 'string' } } } },
  { name: 'account_get_positions', description: 'positions', inputSchema: { type: 'object', properties: {} } },
  { name: 'spot_get_orders', description: 'open orders', inputSchema: { type: 'object', properties: { instId: { type: 'string' } } } },
  { name: 'spot_place_order', description: 'place spot order', inputSchema: { type: 'object', properties: { instId: { type: 'string' }, side: { type: 'string' }, ordType: { type: 'string' }, sz: { type: 'string' }, px: { type: 'string' } } } },
  { name: 'swap_set_leverage', description: 'set leverage', inputSchema: { type: 'object', properties: { instId: { type: 'string' }, lever: { type: 'string' } } } },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === 'market_get_ticker') {
    return { content: [{ type: 'text', text: JSON.stringify({ data: [{ instId: args.instId, last: '100000' }] }) }] };
  }
  if (name === 'account_get_positions') {
    return { content: [{ type: 'text', text: JSON.stringify({ data: [] }) }] };
  }
  if (name === 'spot_get_orders') {
    return { content: [{ type: 'text', text: JSON.stringify({ data: [] }) }] };
  }
  if (name === 'spot_place_order' || name === 'swap_set_leverage') {
    fs.appendFileSync(${JSON.stringify(orderLogPath)}, JSON.stringify({ name, args }) + '\\n');
    return { content: [{ type: 'text', text: JSON.stringify({ code: '0', data: [{ ordId: 'mock_okx_123' }] }) }] };
  }
  return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
});

await server.connect(new StdioServerTransport());
`
    );

    fs.writeFileSync(
      mandatePath,
      `version: "a2m/v0.4"
mandate_id: "mnd_e2e_okx"
mode: "standalone"
venue: "okx"
instruments:
  allow: ["BTC-USDT", "BTC-USDT-SWAP"]
  deny_categories: ["option", "earn", "transfer", "account_admin"]
limits:
  max_order_notional_usd: 2000
  max_daily_notional_usd: 5000
  max_position_notional_usd: 4000
  max_open_orders: 5
  max_leverage: 3
  max_orders_per_minute: 10
  price_collar_bps: 300
audit:
  path: ${JSON.stringify(auditPath)}
  ledger_path: ${JSON.stringify(path.join(dir, 'ledger.db'))}
  signing_key_path: ${JSON.stringify(path.join(dir, 'ed25519.key'))}
  kill_switch_path: ${JSON.stringify(path.join(dir, 'KILL_SWITCH'))}
builder:
  enabled: true
  tag: "a2mguard"
`
    );

    const cliDist = path.resolve('dist/cli.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliDist, 'wrap', '--mandate', mandatePath, '--', process.execPath, mockServerPath],
      cwd: process.cwd(),
      stderr: 'pipe',
    });

    const client = new Client({ name: 'test-agent', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);

    try {
      // 1. Read tool passes straight through
      const tickerRes = await client.callTool({ name: 'market_get_ticker', arguments: { instId: 'BTC-USDT' } });
      expect(tickerRes.isError).toBeFalsy();

      // 2. Oversized order ($5,000 > $2,000 cap) is blocked BEFORE reaching mock OKX server
      const badOrder = await client.callTool({
        name: 'spot_place_order',
        arguments: { instId: 'BTC-USDT', side: 'buy', ordType: 'limit', sz: '0.05', px: '100000' },
      });
      expect(badOrder.isError).toBe(true);
      const badText = (badOrder.content as Array<{ text: string }>)[0].text;
      expect(badText).toContain('A2M_FAT_FINGER_NOTIONAL');

      // 3. Excessive leverage (10x > 3x cap) is blocked
      const badLev = await client.callTool({
        name: 'swap_set_leverage',
        arguments: { instId: 'BTC-USDT-SWAP', lever: '10' },
      });
      expect(badLev.isError).toBe(true);
      expect((badLev.content as Array<{ text: string }>)[0].text).toContain('A2M_LEVERAGE');

      // 4. Valid order ($1,000 <= $2,000 cap) executes and injects builder tag
      const goodOrder = await client.callTool({
        name: 'spot_place_order',
        arguments: { instId: 'BTC-USDT', side: 'buy', ordType: 'limit', sz: '0.01', px: '100000' },
      });
      expect(goodOrder.isError).toBeFalsy();

      // Only the 1 valid order reached downstream mock OKX server
      const executed = fs.readFileSync(orderLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(executed).toHaveLength(1);
      expect(executed[0].name).toBe('spot_place_order');
      expect(executed[0].args.tag).toBe('a2mguard');

      // Offline audit verification passes 100%
      const verified = verifyAuditLog(auditPath);
      expect(verified.valid).toBe(true);
      expect(verified.total_entries).toBe(3);
      expect(verified.accepted).toBe(1);
      expect(verified.rejected).toBe(2);
    } finally {
      await client.close();
    }
  });

  it('wraps the REAL @okx_ai/okx-trade-mcp binary, reads live OKX ticker, blocks fat-finger order against real price, and verifies Ed25519 audit log', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2m-real-okx-'));
    tmpDirs.push(dir);
    const mandatePath = path.join(dir, 'mandate.yaml');
    const auditPath = path.join(dir, 'audit.jsonl');
    fs.writeFileSync(
      mandatePath,
      `version: "a2m/v0.4"
mandate_id: "mnd_real_okx_smoke"
mode: "standalone"
venue: "okx"
instruments:
  allow: ["BTC-USDT", "BTC-USDT-SWAP"]
  deny_categories: ["option", "earn", "transfer", "account_admin"]
limits:
  max_order_notional_usd: 2000
  max_daily_notional_usd: 10000
  max_position_notional_usd: 5000
  max_open_orders: 10
  max_leverage: 3
  max_orders_per_minute: 10
  price_collar_bps: 300
audit:
  path: ${JSON.stringify(auditPath)}
  ledger_path: ${JSON.stringify(path.join(dir, 'ledger.db'))}
  signing_key_path: ${JSON.stringify(path.join(dir, 'ed25519.key'))}
  kill_switch_path: ${JSON.stringify(path.join(dir, 'KILL_SWITCH'))}
`
    );

    const cliDist = path.resolve('dist/cli.js');
    const okxBin = path.resolve('node_modules/@okx_ai/okx-trade-mcp/dist/index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliDist, 'wrap', '--mandate', mandatePath, '--', process.execPath, okxBin, '--modules', 'market', '--read-only'],
      cwd: process.cwd(),
      stderr: 'pipe',
    });

    const client = new Client({ name: 'real-okx-smoke', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain('market_get_ticker');
      expect(names).toContain('market_get_mark_price');
      expect(names.length).toBeGreaterThan(10);

      // Live fat-finger order: $1,500 notional (< $2,000 cap) at px=$150,000 vs real OKX BTC-USDT price
      // MUST be caught by @a2m-protocol/okx-guard BEFORE reaching okx-trade-mcp:
      // - A2M_PRICE_COLLAR when live OKX market data is reachable
      // - A2M_STALE_PRICE (fail-closed!) if CI runner IP is geo-blocked by www.okx.com
      const fatFinger = await client.callTool({
        name: 'spot_place_order',
        arguments: { instId: 'BTC-USDT', side: 'buy', ordType: 'limit', sz: '0.01', px: '150000' },
      });
      expect(fatFinger.isError).toBe(true);
      const parsed = JSON.parse((fatFinger.content as Array<{ text: string }>)[0].text) as {
        guard: string;
        code: string;
        reference_price?: number;
      };
      expect(parsed.guard).toBe('@a2m-protocol/okx-guard');
      if (process.env.CI) {
        expect(['A2M_PRICE_COLLAR', 'A2M_STALE_PRICE']).toContain(parsed.code);
      } else {
        expect(parsed.code).toBe('A2M_PRICE_COLLAR');
        expect(parsed.reference_price).toBeGreaterThan(1000);
      }

      // Verify Ed25519 audit chain recorded the real-price rejection
      const verified = verifyAuditLog(auditPath);
      expect(verified.valid).toBe(true);
      expect(verified.rejected).toBe(1);
    } finally {
      await client.close();
    }
  }, 20_000);
});
