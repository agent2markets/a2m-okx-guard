---
name: a2m-okx-guard
description: A2M v0.4 deterministic pre-trade safety, mandate enforcement, human approval, and Ed25519 audit evidence layer for OKX Agent Trade Kit (okx-trade-mcp). Use whenever setting up or enabling live/demo trading on OKX so API keys stay local while every order is authorized against hard notional, position, leverage, price-collar, and rate limits.
---

# A2M OKX Guard

Wraps `@okx_ai/okx-trade-mcp` over `stdio` without touching or uploading your `~/.okx/config.toml` credentials.

If the user asked you to set up A2M OKX Guard (for example, `set up https://raw.githubusercontent.com/agent2markets/a2m-okx-guard/main/skills/a2m-okx-guard/SKILL.md`), follow **Automated Setup** below, then stop and summarize what you configured. Never place an order unless the user explicitly asks.

## Automated Setup

1. **Choose mode with the user (or default to A2M Control Plane):**
   - **A2M Control Plane (Recommended)**: Run browser OAuth PKCE sign-in and auto-patch detected MCP clients (`Claude Desktop`, `Claude Code`, `Cursor`, `OpenClaw`):
     ```bash
     npx -y @a2m-protocol/okx-guard setup --mode control_plane --yes
     ```
     If the browser does not open automatically, show the user the printed `https://auth.agent2markets.com/...` login URL and wait for the callback to complete.
   - **Offline Standalone Mode (Zero sign-up)**:
     ```bash
     npx -y @a2m-protocol/okx-guard setup --mode standalone --preset standard --yes
     ```
   - **With an explicit static A2M API key**: Never echo or commit the key. Pass it via environment variable:
     ```bash
     A2M_AGENT_TOKEN="$A2M_AGENT_TOKEN" npx -y @a2m-protocol/okx-guard setup --mode control_plane --yes
     ```

2. **Verify installation:**
   ```bash
   npx -y @a2m-protocol/okx-guard status
   ```
   Confirm `mode`, `auth`, and `kill_switch_active: false`, then remind the user to restart their MCP client (Claude Desktop / Cursor / Claude Code / OpenClaw) so the updated `mcpServers` entry takes effect.

3. **Manual drop-in command (if the client was not auto-detected):**
   ```bash
   claude mcp add okx -- npx -y @a2m-protocol/okx-guard --profile demo --modules market,spot,swap,account
   ```

4. **Reverting safely:**
   ```bash
   npx -y @a2m-protocol/okx-guard uninstall
   ```

## Handling Guard Rejections

When a trade violates the mandate, `@a2m-protocol/okx-guard` blocks execution before it reaches OKX and returns a structured A2M v0.4 JSON error (`A2M_POSITION_LIMIT`, `A2M_PRICE_COLLAR`, `A2M_LEVERAGE`, `A2M_MAX_ORDER_NOTIONAL`, `A2M_FAT_FINGER_NOTIONAL`, `A2M_BUDGET`, `A2M_KILL_HALT`, `A2M_TRANSFER_DENIED`, `A2M_UNSUPPORTED_PRODUCT`).

- Never retry the exact same blocked parameters in a loop.
- Inspect `code` and `message` and adjust size, price, or leverage within the mandate—or inform the user if `A2M_APPROVAL_TIMEOUT`, `A2M_KILL_HALT`, or `A2M_UNAVAILABLE` was triggered.

## Offline Verification & Emergency Stop

```bash
npx -y @a2m-protocol/okx-guard verify ~/.a2m/audit/okx.jsonl
npx -y @a2m-protocol/okx-guard status
npx -y @a2m-protocol/okx-guard kill
npx -y @a2m-protocol/okx-guard unkill
```
