# Security Policy

## Architectural Guarantee

`@a2m-protocol/okx-guard` is designed around **zero key custody** and **fail-closed enforcement**:

- OKX API keys, secrets, and passphrases remain exclusively with the local downstream `@okx_ai/okx-trade-mcp` process (`~/.okx/config.toml` or local environment variables) and are never read or transmitted by `@a2m-protocol/okx-guard`.
- Any unmapped or unknown tool exposed by a downstream MCP server is denied by default (`A2M_UNSUPPORTED_PRODUCT`).
- If a configured A2M Control Plane is unreachable or a live reference price cannot be obtained when a price collar is enabled, write orders fail closed.

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities or bypasses.

Email **security@a2m.dev** with:
1. A clear description of the vulnerability and affected version.
2. Minimal reproduction steps (using OKX demo/simulated trading or a mock MCP server—never live funds).
3. Impact assessment.

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.
