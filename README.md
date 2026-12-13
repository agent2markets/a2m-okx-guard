# `@a2m-protocol/okx-guard`

Deterministic pre-trade authorization, risk enforcement, human-in-the-loop approvals, and Ed25519 tamper-evident audit trails for **OKX Agent Trade Kit (`@okx_ai/okx-trade-mcp`)**—implementing the open **A2M v0.4** protocol ([a2m.dev](https://a2m.dev)).

## Why `@a2m-protocol/okx-guard`?

`@okx_ai/okx-trade-mcp` keeps OKX API keys safely on your machine, but once you disable `--read-only` to trade live, an LLM agent can still breach account limits through stateless order races, resting open orders, hidden leverage changes, fat-finger prices, or prompt-injected skills.

`@a2m-protocol/okx-guard` wraps `okx-trade-mcp` in one line over `stdio`:
- **Zero key custody**: `~/.okx/config.toml` and OKX API secrets never leave your machine and are never sent to A2M.
- **Zero changes to OKX ATK**: All verified read-only tools pass straight through.
- **Direct A2M Control Plane integration (default)**: Fetches live ticker/mark price, positions, and resting open orders (`working_buy_qty` / `working_sell_qty`) locally and sends only the normalized A2M `OrderIntent` + snapshot to your A2M service (`POST /v2/finn/authorize`), then reconciles execution receipts (`POST /v2/finn/execution-reports`).
- **Offline Standalone mode**: Optional air-gapped local engine with SQLite WAL atomic budget reservations and local Ed25519 hash-chained audit logs.
- **Fail-closed by default**: Any unknown mutating tool or unreachable authorization server rejects deterministically using official A2M v0.4 codes (`A2M_POSITION_LIMIT`, `A2M_PRICE_COLLAR`, `A2M_LEVERAGE`, `A2M_MAX_ORDER_NOTIONAL`, `A2M_UNSUPPORTED_PRODUCT`).

## Quickstart

### 1. Connect to an A2M Control Plane (Recommended)

Keep your OKX credentials local in `~/.okx/config.toml` (or `OKX_API_KEY` / `OKX_SECRET_KEY` / `OKX_PASSPHRASE`), and wrap `okx-trade-mcp` in your MCP client config (Claude Desktop, Cursor, OpenClaw):

```json
{
  "mcpServers": {
    "okx-a2m": {
      "command": "npx",
      "args": [
        "@a2m-protocol/okx-guard",
        "wrap",
        "--endpoint",
        "https://api.finaiway.com",
        "--token",
        "YOUR_A2M_AGENT_TOKEN",
        "--",
        "npx",
        "@okx_ai/okx-trade-mcp",
        "--profile",
        "demo",
        "--modules",
        "market,spot,swap,account"
      ]
    }
  }
}
```

You can also pass `A2M_API_URL` and `A2M_AGENT_TOKEN` via environment variables.

### 2. Offline / Standalone Mode (Local Mandate File)

```bash
# Generate ~/.a2m/mandate.yaml and an Ed25519 signing key
npx @a2m-protocol/okx-guard init

# Set mode: "standalone" in ~/.a2m/mandate.yaml, then wrap okx-trade-mcp
npx @a2m-protocol/okx-guard wrap --mandate ~/.a2m/mandate.yaml -- \
  npx @okx_ai/okx-trade-mcp --profile demo

# Verify every Ed25519 SignedDecision and SHA-256 hash-chain link offline
npx @a2m-protocol/okx-guard verify ~/.a2m/audit/okx.jsonl

# Check daily notional usage or activate emergency kill switch
npx @a2m-protocol/okx-guard status
npx @a2m-protocol/okx-guard kill
```

## Agent Skill

This repository includes an OKX Agent Skills compatible package in [`skills/a2m-okx-guard/SKILL.md`](skills/a2m-okx-guard/SKILL.md).

## Security

See [`SECURITY.md`](SECURITY.md) for our threat model and responsible disclosure policy.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
