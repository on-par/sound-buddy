# An AI app on the same Mac reads scores and console channels through an in-app MCP server that is off by default and read-only

- Status: Accepted
- Date: 2026-12-23
- Builds on: [ADR-0006](0006-tier-2-console-network-consent-is-granted-only-by-the-first-run-modal-never-by-a-settings-toggle.md) (console consent), [ADR-0061](0061-osc-feasibility-spike-371-concludes-feasible-with-environmental-risk-packages-console-owns-the-wire-format-electron-main-owns-the-socket.md) (discovery)

## Context

The owner wants MCP first for the Buddy tools: ask any AI app for the latest score or for what a
console channel is set to. Letting AI change the console may come later. It is not wanted now.
Screen Buddy already has an MCP server inside the app: off by default, bearer token, loopback.

## Decision

1. **The server runs inside the app**, on `http://127.0.0.1:7413/mcp` (Screen Buddy uses 7412 and
   Booth Buddy 7414). It is stateless Streamable HTTP written on Node's `http`, with no new
   dependency. A separate process would need its own copy of the settings, the score history and
   the console consent.
2. **It is off by default.** Settings > General > AI access (MCP) turns it on. The choice and a random
   256-bit token are kept in `mcp-access.json` (owner-only, 0600), not in `settings.json`, so the
   token never reaches the renderer. Main puts it straight on the clipboard. "Make a new key"
   disconnects every AI app that has the old one.
3. **Requests need the token, the exact Host, and no foreign Origin.** A web page in the user's
   browser cannot reach it.
4. **Every tool is a read:** `get_latest_score`, `list_scores`, `find_consoles`, `list_channels`,
   `get_channel`. `mcp-read-only-gate.test.ts` fails if any MCP file reaches a console write path.
5. **Console tools need the existing console consent**, granted only in its modal (ADR-0006). They
   check it again on every read. They contact only RFC 1918 addresses, send only `/node`, `/info` and
   `/xinfo` reads, and run one at a time.
6. **No live meters.** They need an `/xremote` subscription, and the console serves only four clients.

## Consequences

- The user can connect Claude Code or any MCP app that supports HTTP servers with a header. An app
  that can only reach public URLs cannot connect.
- The AI app receives scores, recording names, channel names, levels and processing, and may send
  them to its provider. The settings text says so. Sound Buddy itself sends them only to the program
  on this Mac that holds the token.
- A control tool needs a new ADR, its own opt-in, and a change to the gate test.
