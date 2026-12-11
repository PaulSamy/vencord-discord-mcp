# DiscordMCP

**A Vencord plugin that lets Claude (or any MCP client) work with your Discord client: search, read, summarize, track deadlines, and optionally send messages.**

Made by **Queryo**.

> [!WARNING]
> **This is a Vencord user plugin. Use it at your own risk.**
>
> - Client modifications such as Vencord break [Discord's Terms of Service](https://discord.com/terms). Your account could be limited or banned. The authors take no responsibility for that.
> - This plugin gives an AI model access to messages your account can see, **including other people's messages in your DMs and servers**. Think about their privacy before you point it at a chat.
> - Not affiliated with, endorsed by, or supported by Discord, Vencord, or Anthropic. Don't ask Vencord for support with it.

## How it works

```
Claude ──stdio──> mcp/server.mjs ──HTTP 127.0.0.1 + token──> Vencord plugin (native.ts → index.tsx) ──> your Discord client
```

- The plugin's native side opens a server on `127.0.0.1` with a random token each time Discord starts, and writes them to `~/.discord-mcp/bridge.json`.
- The MCP server reads that file and forwards tool calls. It has no dependencies, just Node 18+.
- Every request runs inside your own logged-in client, through Discord's own stores and API calls.

## Built to save tokens

- **Compact output.** Results are TSV tables with short UTC times (`12-08 19:20`), not pretty JSON. Long messages are clipped (default 280 characters, configurable).
- **Names instead of ids.** `read channel:"Alex"` and `search in:"My Server"` resolve names with fuzzy matching, so Claude doesn't need a lookup call first. An ambiguous name returns the candidates instead of a guess.
- **Work happens in the client.** `digest`, `deadlines`, and `mentions` compute stats, highlights, and dates inside Discord and return only the result.
- **Only what's new.** `since_last: true` on `read`, `digest`, and `mentions` returns only messages after the last check, tracked locally.
- **Server-side search.** `search` uses Discord's own search index instead of downloading history.
- **Hard caps.** Each tool limits its rows, and the MCP server truncates output over 12,000 characters (`DISCORD_MCP_MAX_OUTPUT`).
- **Short tool descriptions** plus one set of server instructions, so the tool list itself costs little.

## Tools

| Tool | What it does |
|---|---|
| `whoami` | Your account, plus whether writes and the allowlist are on |
| `guilds` | Servers you're in |
| `channels` | Channels you can see in a server (hidden ones are skipped) |
| `dms` | Recent DMs with last-activity time, no content |
| `resolve` | Fuzzy-find servers and chats by name |
| `read` | Messages from one chat, oldest first, with `before`/`after` paging, `since_last`, and attachments |
| `search` | Discord's search within a server or chat. `verbose` adds full text and channel ids, which you need to read threads and forum posts |
| `mentions` | Messages that mention you, your roles, or `@everyone` |
| `deadlines` | Dates and "due in 24 hours"-style deadlines pulled from announcement channels, sorted, with time left |
| `digest` | Message count, top posters, mentions of you, links, files, next deadline, and the top highlights |
| `pins` | Pinned messages |
| `connections` | Your linked accounts |
| `send` / `edit` / `react` | Write tools. **Off by default.** |
| `audit` | Log of every write made through the plugin |

## Safety settings

In Vencord settings → Plugins → DiscordMCP:

- **allowWrites** (default off): `send`, `edit`, and `react` refuse to run until you turn this on. Writes also need a strong, unambiguous name match, so a vague name won't send to the wrong chat.
- **allowlist**: comma-separated channel ids. When set, every read and write is limited to those channels.
- **maxChars**: characters kept per message in compact output.

The bridge only listens on `127.0.0.1`, rejects any request with a browser `Origin` header, needs the per-session bearer token, and caps request bodies at 64 KB.

## Install

You need a [Vencord development install](https://docs.vencord.dev/installing/) (built from source), plus Node 18 or newer.

1. Clone this repo into Vencord's user plugins folder:
   ```sh
   cd path/to/Vencord/src/userplugins
   git clone https://github.com/PaulSamy/vencord-discord-mcp DiscordMCP
   ```
2. Build and inject Vencord:
   ```sh
   cd path/to/Vencord
   pnpm build
   pnpm inject
   ```
3. Restart Discord, then enable **DiscordMCP** under Settings → Vencord → Plugins.
4. Add the MCP server to Claude Code:
   ```sh
   claude mcp add discord -- node path/to/Vencord/src/userplugins/DiscordMCP/mcp/server.mjs
   ```
   Or add it to Claude Desktop's `claude_desktop_config.json`:
   ```json
   {
     "mcpServers": {
       "discord": {
         "command": "node",
         "args": ["path/to/Vencord/src/userplugins/DiscordMCP/mcp/server.mjs"]
       }
     }
   }
   ```

After changing the plugin, rebuild and press `Ctrl+R` in Discord to reload it.

## Example prompts

- "What's new in the Book Club server since I last checked?"
- "Any deadlines coming up in My Study Group?"
- "Did anyone mention me today?"
- "Search the Dev server for 'release date'."
- "Reply 'on my way' to Alex." (needs `allowWrites`)

## Limits

- Discord changes its internal stores and endpoints without notice. Expect occasional breakage after client updates.
- Deadline extraction is pattern-based. It handles dates like "December 13 at 13:00 UTC", "3rd of March 5pm", and "you have 24 hours", but it can miss unusual wording.
- Discord's search index can need a few seconds to build the first time. `search` then tells you to retry.
- Device lists and profile editing aren't available.

## Roadmap

Planned updates. Pick one up, or open an issue first for anything large. Contributors and AI agents: see [AGENTS.md](AGENTS.md) for how the code fits together.

| Update | Type | Where | Status |
|---|---|---|---|
| Clear error for a server or chat id you can't see (for example after leaving the server), instead of Discord's "Unknown Channel" | read | `index.tsx` `resolveTarget` | Planned |
| Threads and forum posts: list a forum's posts, read a thread by name | read | `index.tsx` (`resolveChannel`, new handler) | Planned |
| Fetch an attachment on request, so the model can see images and PDFs | read | `index.tsx`, `native.ts` for the download | Planned |
| Friends and blocked lists | read | `index.tsx` (`RelationshipStore`) | Planned |
| `search` paging with `offset` past the first 25 hits | read | `index.tsx` search handler | Planned |
| `limit` fills up after system messages are filtered out | read | `index.tsx` `readWindow` | Planned |
| Deadline formats: numeric dates (`13/12`), weekdays ("by Sunday"), "tomorrow" | read | `utils.ts` `extractDeadlines` | Planned |
| Mark a channel as read | write | `index.tsx` | Planned |
| Pin or unpin a message, create a thread from a message | write | `index.tsx` | Planned |
| Edit profile (bio, display name) | write | `index.tsx` | Blocked: the endpoint isn't confirmed yet |
| Unit tests for `utils.ts` in the repo | tooling | new `test/` folder | Planned |
| Device list | read | none | Not possible: Discord's client doesn't expose it |

## License

[GPL-3.0-or-later](LICENSE), the same license as Vencord.
