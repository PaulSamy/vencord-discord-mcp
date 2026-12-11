# Guide for contributors and AI agents

Read this before changing DiscordMCP. The planned work is listed in the README's [Roadmap](README.md#roadmap).

## Layout

| File | Runs in | Job |
|---|---|---|
| `index.tsx` | Discord renderer (Vencord plugin) | Tool handlers. Reads Discord stores and calls Discord's REST API through `RestAPI`. |
| `native.ts` | Electron main process | HTTP bridge on `127.0.0.1` with a per-session token. Queues requests for the renderer and returns its answers. Also downloads attachments from Discord's CDN to `~/.discord-mcp/downloads`. |
| `utils.ts` | Renderer, no Discord imports | Pure helpers: fuzzy matching, deadline extraction, time formatting, tables. Safe to unit test in Node. |
| `mcp/server.mjs` | Node, launched by the MCP client | stdio MCP server. Holds the tool list and renders results as TSV. No dependencies. |

## Request flow

1. The MCP client calls a tool, for example `read`.
2. `mcp/server.mjs` reads `~/.discord-mcp/bridge.json` and POSTs `{ op, args }` to the bridge.
3. `native.ts` checks the token and Origin, queues the request, and waits.
4. `index.tsx` long-polls with `Native.pull()`, runs `handlers[op]`, and answers with `Native.respond()`.
5. `mcp/server.mjs` renders the result. `{ cols, rows }` becomes TSV, other keys become `key: value` lines, and an `image` key becomes MCP image content.

## Adding a tool

1. Add a handler to the `handlers` map in `index.tsx`. The key is the op name.
2. Add the tool to the `tools` array in `mcp/server.mjs` with the same name, a one-line description, and an input schema.
3. Add a row to the Tools table in `README.md`, and update the Roadmap if it was listed there.

## Conventions

- **Save tokens.** Return `table(cols, rows)` from `utils.ts`, with short times from `shortTime()` and text cut with `clip()`. Keep tool descriptions to one line, since every session pays for them.
- **Resolve names.** Use `resolveChannel()` and `resolveTarget()`, so tools accept names as well as ids. Ambiguous names must throw with the candidates, never guess.
- **Respect the allowlist.** Call `assertAllowed(channelId)` before reading or writing a channel.
- **Writes.** Get the target with `writeTarget(args)`, which checks `allowWrites` and requires a strict name match. Log every write with `audit()`.
- **No bulk dumps.** No tool should read every DM or every channel at once. Reads target a chat or server the user named.
- **No new dependencies** in the plugin or the MCP server.
- **Errors** are thrown as `Error` with a short message. The bridge returns it to the MCP client as text.

## Build and test

From the Vencord root (this folder lives in `src/userplugins/DiscordMCP`):

```sh
pnpm build --dev          # or: node scripts/build/build.mjs --dev
pnpm test:ts              # typecheck
node --check src/userplugins/DiscordMCP/mcp/server.mjs
```

- After a renderer change (`index.tsx`, `utils.ts`), press `Ctrl+R` in Discord.
- After a `native.ts` change, fully restart Discord.
- `mcp/server.mjs` changes apply on the next MCP call.
- `utils.ts` has unit tests that run without Discord or a build step: `node --test test/utils.test.mjs` (Node 22.18+). Add a test when you change `utils.ts`.

## Contributing upstream

This plugin is not part of Vencord. Don't open issues or pull requests about it in Vencord's repo, and follow Vencord's AI policy if you post it in their community: disclose AI help, and write posts yourself.
