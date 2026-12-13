# `@a2m-protocol/okx-guard`

Deterministic pre-trade authorization, risk enforcement, human-in-the-loop approvals, and Ed25519 tamper-evident audit trails for **OKX Agent Trade Kit (`@okx_ai/okx-trade-mcp`)**—implementing the open **A2M v0.4** protocol ([a2m.dev](https://a2m.dev)).

## Why `@a2m-protocol/okx-guard`?

`@okx_ai/okx-trade-mcp` keeps OKX API keys safely on your machine, but once you disable `--read-only` to trade live, an LLM agent can still breach account limits through stateless order races, resting open orders, hidden leverage changes, fat-finger prices, or prompt-injected skills.

`@a2m-protocol/okx-guard` acts as a drop-in guarded proxy for `okx-trade-mcp` over `stdio`:
- **Zero key custody**: `~/.okx/config.toml` and OKX API secrets never leave your machine and are never sent to A2M.
- **Zero changes to OKX ATK**: All verified read-only tools pass straight through; all OKX flags (`--profile`, `--demo`, `--modules`) forward unchanged.
- **Browser OAuth PKCE + auto-refresh**: Sign in once with `setup` (or `login`) against `auth.agent2markets.com`—no manual Agent creation or API token copy-pasting.
- **Direct A2M Control Plane integration (default)**: Fetches live ticker/mark price, positions, and resting open orders (`working_buy_qty` / `working_sell_qty`) locally and sends only the normalized A2M `OrderIntent` + snapshot to your A2M service (`POST /v2/finn/authorize`), then reconciles execution receipts (`POST /v2/finn/execution-reports`).
- **Offline Standalone mode**: Optional air-gapped local engine with SQLite WAL atomic budget reservations and local Ed25519 hash-chained audit logs.
- **Fail-closed by default**: Any unknown mutating tool or unreachable authorization server rejects deterministically using official A2M v0.4 codes (`A2M_POSITION_LIMIT`, `A2M_PRICE_COLLAR`, `A2M_LEVERAGE`, `A2M_MAX_ORDER_NOTIONAL`, `A2M_UNSUPPORTED_PRODUCT`).

## Quickstart (30 seconds)

### Option 1: One-command interactive setup (Recommended)

```bash
npx @a2m-protocol/okx-guard setup
```

`setup` automatically:
1. Checks your local `~/.okx/config.toml` profiles (never reads or uploads your OKX keys).
2. Signs you in to A2M via browser OAuth (PKCE + auto-refreshing session in `~/.a2m/credentials.json`, chmod `600`)—or configures **Offline Standalone Mode** with zero sign-up.
3. Detects **Claude Desktop**, **Claude Code**, **Cursor**, and **OpenClaw**, wraps any existing `okx-trade-mcp` config in-place (preserving your `--profile`, `--modules`, and `env`), and saves lossless backups.

To revert all MCP client configs at any time:

```bash
npx @a2m-protocol/okx-guard uninstall
```

### Option 2: Let your AI agent install it for you

Paste this into Claude Code, Cursor, or OpenClaw:

> Set up A2M OKX Guard from `https://raw.githubusercontent.com/agent2markets/a2m-okx-guard/main/skills/a2m-okx-guard/SKILL.md`

### Option 3: Drop-in MCP command (Manual)

Replace `@okx_ai/okx-trade-mcp` with `@a2m-protocol/okx-guard`—all OKX flags pass straight through:

```bash
# Claude Code
claude mcp add okx -- npx -y @a2m-protocol/okx-guard --profile demo --modules market,spot,swap,account
```

Or in `claude_desktop_config.json` / `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "okx": {
      "command": "npx",
      "args": [
        "-y",
        "@a2m-protocol/okx-guard",
        "--profile",
        "demo",
        "--modules",
        "market,spot,swap,account"
      ]
    }
  }
}
```

*(You can still use `wrap --endpoint ... --token ... -- <custom-command>` or set `A2M_API_URL` / `A2M_AGENT_TOKEN` environment variables if you prefer explicit static tokens or a custom downstream binary.)*

## Operations & Offline Audit Verification

```bash
# Refresh or switch A2M browser login session
npx @a2m-protocol/okx-guard login
npx @a2m-protocol/okx-guard logout

# Check daily notional usage, auth state, and kill switch
npx @a2m-protocol/okx-guard status

# Emergency kill switch (blocks all new orders immediately; cancellations stay allowed)
npx @a2m-protocol/okx-guard kill
npx @a2m-protocol/okx-guard unkill

# Verify every Ed25519 SignedDecision and SHA-256 hash-chain link offline
npx @a2m-protocol/okx-guard verify ~/.a2m/audit/okx.jsonl
```

## Agent Skill

This repository includes an OKX Agent Skills compatible package in [`skills/a2m-okx-guard/SKILL.md`](skills/a2m-okx-guard/SKILL.md).

## Security

See [`SECURITY.md`](SECURITY.md) for our threat model and responsible disclosure policy.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
