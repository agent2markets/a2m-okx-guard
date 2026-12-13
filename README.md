# `@a2m-protocol/okx-guard`

Deterministic pre-trade authorization, risk enforcement, human-in-the-loop approvals, and Ed25519 tamper-evident audit trails for **OKX Agent Trade Kit (`@okx_ai/okx-trade-mcp`)**—implementing the open **A2M v0.4** protocol ([a2m.dev](https://a2m.dev)).

## Why `@a2m-protocol/okx-guard`?

`@okx_ai/okx-trade-mcp` keeps OKX API keys safely on your machine, but once you disable `--read-only` to trade live, an LLM agent can still breach account limits through stateless order races, resting open orders, hidden leverage changes, fat-finger prices, or prompt-injected skills.

`@a2m-protocol/okx-guard` is a drop-in guarded proxy for `okx-trade-mcp` over `stdio`:
- **Zero key custody**: `~/.okx/config.toml` and OKX API secrets never leave your machine and are never sent to A2M.
- **Zero changes to OKX ATK**: All verified read-only tools pass straight through; all OKX flags (`--profile`, `--demo`, `--live`, `--modules`, `--site`) forward unchanged.
- **Zero-prompt setup aligned with `okx-trade-mcp`**: Run `setup` once—signs in via browser OAuth (PKCE + auto-refreshing session) and configures your MCP client(s) immediately with lossless backups.
- **Direct A2M Control Plane integration (default)**: Built on [`@a2m-protocol/sdk`](https://www.npmjs.com/package/@a2m-protocol/sdk) and [`@a2m-protocol/mcp`](https://www.npmjs.com/package/@a2m-protocol/mcp). Fetches live ticker/mark price, positions, and resting open orders (`working_buy_qty` / `working_sell_qty`) locally, sends only the normalized A2M `OrderIntent` + snapshot to `POST /v2/finn/authorize`, verifies the server Ed25519 signature via `GET /v2/trust/keys`, enforces `client_hook` invariants, and reconciles execution receipts via `POST /v2/finn/execution-reports`. Defaults to the public hosted endpoint (`https://api.finaiway.com`); pass `--endpoint <your-a2m-server>` for any self-hosted A2M engine or `--offline` for zero-server local enforcement.
- **Offline Standalone mode**: Pass `--offline` for an air-gapped local engine with SQLite WAL atomic budget reservations and local Ed25519 hash-chained audit logs.
- **Fail-closed by default**: Any unknown mutating tool or unreachable authorization server rejects deterministically using official A2M v0.4 codes (`A2M_POSITION_LIMIT`, `A2M_PRICE_COLLAR`, `A2M_LEVERAGE`, `A2M_MAX_ORDER_NOTIONAL`, `A2M_UNSUPPORTED_PRODUCT`).

## Quickstart

### Option 1: One-command setup (Zero prompts, aligned with OKX)

```bash
# Auto-detect installed clients (wraps any existing okx-trade-mcp in-place)
npx -y @a2m-protocol/okx-guard setup

# Or target a specific client (1:1 with `okx-trade-mcp setup --client ...`)
npx -y @a2m-protocol/okx-guard setup --client cursor
npx -y @a2m-protocol/okx-guard setup --client claude-desktop --profile demo
npx -y @a2m-protocol/okx-guard setup --client openclaw
```

Supported `--client` targets: `claude-desktop`, `claude-code`, `cursor`, `windsurf`, `vscode`, `openclaw`.

For air-gapped local enforcement without signing in:

```bash
npx -y @a2m-protocol/okx-guard setup --offline
```

To revert all MCP client configs losslessly at any time:

```bash
npx -y @a2m-protocol/okx-guard uninstall
```

### Option 2: Let your AI agent install it for you

Paste this into Claude Code, Cursor, or OpenClaw:

> Set up A2M OKX Guard from `https://raw.githubusercontent.com/agent2markets/a2m-okx-guard/main/skills/a2m-okx-guard/SKILL.md`

### Option 3: Drop-in MCP command (Manual)

Replace `@okx_ai/okx-trade-mcp` with `@a2m-protocol/okx-guard`—all OKX flags pass straight through:

```bash
claude mcp add okx -- npx -y @a2m-protocol/okx-guard --modules all
```

Or in `claude_desktop_config.json` / `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "okx-trade-mcp": {
      "command": "npx",
      "args": ["-y", "@a2m-protocol/okx-guard", "--modules", "all"]
    }
  }
}
```

## Operations & Offline Audit Verification

```bash
# Re-authenticate or sign out of A2M OAuth session
npx -y @a2m-protocol/okx-guard login
npx -y @a2m-protocol/okx-guard logout

# Check active mode, auth session, and kill switch
npx -y @a2m-protocol/okx-guard status

# Emergency kill switch (blocks all new orders immediately; cancellations stay allowed)
npx -y @a2m-protocol/okx-guard kill
npx -y @a2m-protocol/okx-guard unkill

# Verify every Ed25519 SignedDecision and SHA-256 hash-chain link offline
npx -y @a2m-protocol/okx-guard verify ~/.a2m/audit/okx.jsonl
```

## Agent Skill

This repository includes an OKX Agent Skills compatible package in [`skills/a2m-okx-guard/SKILL.md`](skills/a2m-okx-guard/SKILL.md).

## Security

See [`SECURITY.md`](SECURITY.md) for our threat model and responsible disclosure policy.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
