---
name: a2m-okx-guard
description: A2M v0.4 deterministic pre-trade safety, mandate enforcement, human approval, and Ed25519 audit evidence layer for OKX Agent Trade Kit (okx-trade-mcp). Use whenever enabling live or demo write/trading tools on OKX so API keys stay local while every order is authorized against hard notional, position, leverage, price-collar, and rate limits.
---

# A2M OKX Guard

Wraps `@okx_ai/okx-trade-mcp` over `stdio` without touching or uploading your `~/.okx/config.toml` credentials.

## Quick Setup (A2M Control Plane)

Configure your MCP client (`claude_desktop_config.json`, Cursor, or OpenClaw) to wrap `okx-trade-mcp`:

```json
{
  "mcpServers": {
    "okx-a2m-guarded": {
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

For offline / air-gapped local testing, run `npx @a2m-protocol/okx-guard init`, set `mode: "standalone"` in `~/.a2m/mandate.yaml`, and wrap with `--mandate ~/.a2m/mandate.yaml`.

## Handling Guard Rejections

When a trade violates the mandate, `@a2m-protocol/okx-guard` blocks execution before it reaches OKX and returns a structured A2M v0.4 JSON error (`A2M_POSITION_LIMIT`, `A2M_PRICE_COLLAR`, `A2M_LEVERAGE`, `A2M_MAX_ORDER_NOTIONAL`, `A2M_FAT_FINGER_NOTIONAL`, `A2M_BUDGET`, `A2M_KILL_HALT`, `A2M_TRANSFER_DENIED`, `A2M_UNSUPPORTED_PRODUCT`).

- Never retry the exact same blocked parameters in a loop.
- Inspect `code` and `message` and adjust size, price, or leverage within the mandate—or inform the user if `A2M_PENDING_APPROVAL` or `A2M_KILL_HALT` was triggered.

## Offline Verification & Emergency Stop

```bash
npx @a2m-protocol/okx-guard verify ~/.a2m/audit/okx.jsonl
npx @a2m-protocol/okx-guard status
npx @a2m-protocol/okx-guard kill
```
