#!/usr/bin/env node
// DiscordMCP: stdio MCP server that talks to the DiscordMCP Vencord plugin over 127.0.0.1.
// No dependencies. Output is compact TSV to keep token use low.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const CONFIG_FILE = process.env.DISCORD_MCP_BRIDGE ?? join(homedir(), ".discord-mcp", "bridge.json");
const PROTOCOL_VERSION = "2024-11-05";
const MAX_OUTPUT = Number(process.env.DISCORD_MCP_MAX_OUTPUT ?? 12000);

const INSTRUCTIONS = `Discord access through the user's own client. Times are UTC.
- Only read a chat or server the user asked about. Never browse DMs on your own.
- Pass names directly (channel:"Alex", in:"Book Club"); ids are only needed when a name is ambiguous.
- Prefer cheap tools: digest or search before read; since_last:true to get only new messages.
- Page older messages with read before:<older>.
- Write tools (send, edit, react, mark_read, pin, create_thread, profile) only when the user explicitly asked for that exact action. They fail unless the user enabled writes.
- attachment only when the user wants a file looked at; images cost tokens.`;

const str = { type: "string" };
const num = { type: "number" };
const bool = { type: "boolean" };
const obj = (properties = {}, required = []) => ({ type: "object", properties, required });

const tools = [
    ["whoami", "Your account, write and allowlist status.", obj()],
    ["guilds", "Servers you are in.", obj()],
    ["channels", "Channels you can see in a server.", obj({ server: str }, ["server"])],
    ["dms", "Recent DMs and group DMs (no message content).", obj({ limit: num })],
    ["resolve", "Fuzzy-find servers and chats by name.", obj({ query: str }, ["query"])],
    ["read", "Messages from one chat, oldest first. before/after are message ids; since_last returns only new messages.", obj({ channel: str, limit: num, before: str, after: str, since_last: bool, verbose: bool, max_chars: num }, ["channel"])],
    ["search", "Discord's server-side search in a server or chat. verbose adds full text and channel ids (for threads). Page with offset.", obj({ query: str, in: str, limit: num, offset: num, max_chars: num, verbose: bool }, ["query", "in"])],
    ["mentions", "Messages that mention you, your roles or @everyone.", obj({ in: str, limit: num, since_last: bool })],
    ["deadlines", "Upcoming deadlines found in a server's announcement-like channels or one chat.", obj({ in: str, scan: num, past: bool }, ["in"])],
    ["digest", "Summary stats and highlights of a chat instead of raw messages.", obj({ channel: str, limit: num, since_last: bool, highlights: num }, ["channel"])],
    ["pins", "Pinned messages in a chat.", obj({ channel: str }, ["channel"])],
    ["threads", "Threads and forum posts in a channel or forum, or your joined threads in a server. Read one with read channel:<id>.", obj({ in: str }, ["in"])],
    ["friends", "Your friends, or blocked users with blocked:true.", obj({ blocked: bool })],
    ["attachment", "Download one attachment of a message (file name or 1-based index, default first). Small images are shown inline.", obj({ channel: str, message_id: str, file: str }, ["channel", "message_id"])],
    ["connections", "Your linked external accounts.", obj()],
    ["send", "Send a message. Write tool.", obj({ channel: str, text: str, reply_to: str }, ["channel", "text"])],
    ["edit", "Edit your own message. Write tool.", obj({ channel: str, message_id: str, text: str }, ["channel", "message_id", "text"])],
    ["react", "React to a message with an emoji. Write tool.", obj({ channel: str, message_id: str, emoji: str }, ["channel", "message_id", "emoji"])],
    ["mark_read", "Mark a chat as read. Write tool.", obj({ channel: str }, ["channel"])],
    ["pin", "Pin a message, or unpin with unpin:true. Write tool.", obj({ channel: str, message_id: str, unpin: bool }, ["channel", "message_id"])],
    ["create_thread", "Start a thread from a message. Write tool.", obj({ channel: str, message_id: str, name: str }, ["channel", "message_id", "name"])],
    ["profile", "Without arguments: read your display name, bio and pronouns. With any of them: change it (write tool).", obj({ display_name: str, bio: str, pronouns: str })],
    ["audit", "Recent writes made through this MCP.", obj({ limit: num })]
].map(([name, description, inputSchema]) => ({ name, description, inputSchema }));

const toolNames = new Set(tools.map(t => t.name));

async function callBridge(op, args) {
    let config;
    try {
        config = JSON.parse(await readFile(CONFIG_FILE, "utf-8"));
    } catch {
        throw new Error("Discord bridge is not running. Open Discord with Vencord and enable the DiscordMCP plugin.");
    }

    let res;
    try {
        res = await fetch(`http://127.0.0.1:${config.port}/query`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
            body: JSON.stringify({ op, args })
        });
    } catch {
        throw new Error("Discord bridge did not answer. Is Discord open?");
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `bridge returned ${res.status}`);
    return body.result;
}

const cell = v => (v == null ? "" : String(v).replace(/[\t\r\n]+/g, " "));

// Tables become TSV; everything else becomes "key: value" lines.
function render(result) {
    if (result == null || typeof result !== "object") return String(result);

    const lines = [];
    for (const [key, value] of Object.entries(result)) {
        if (key === "cols" || key === "rows" || value === "" || value == null) continue;
        lines.push(`${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`);
    }

    if (Array.isArray(result.cols) && Array.isArray(result.rows)) {
        if (!result.rows.length) lines.push("(none)");
        else {
            lines.push(result.cols.join("\t"));
            for (const row of result.rows) lines.push(row.map(cell).join("\t"));
        }
    }

    const text = lines.join("\n");
    return text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) + `\n…truncated ${text.length - MAX_OUTPUT} chars, narrow the request` : text;
}

const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

async function handle(msg) {
    const { id, method, params } = msg;

    switch (method) {
        case "initialize":
            return reply(id, {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "discord-mcp", version: "1.1.0" },
                instructions: INSTRUCTIONS
            });

        case "ping":
            return reply(id, {});

        case "tools/list":
            return reply(id, { tools });

        case "tools/call": {
            const name = params?.name;
            if (!toolNames.has(name)) return replyError(id, -32602, `unknown tool: ${name}`);
            try {
                const result = await callBridge(name, params.arguments ?? {});
                const content = [];
                if (result?.image) {
                    const { image, ...rest } = result;
                    content.push({ type: "image", data: image.data, mimeType: image.mime }, { type: "text", text: render(rest) });
                } else content.push({ type: "text", text: render(result) });
                return reply(id, { content });
            } catch (err) {
                return reply(id, { content: [{ type: "text", text: String(err?.message ?? err) }], isError: true });
            }
        }

        default:
            if (id === undefined) return;
            return replyError(id, -32601, `method not found: ${method}`);
    }
}

createInterface({ input: process.stdin }).on("line", line => {
    if (!line.trim()) return;
    let msg;
    try {
        msg = JSON.parse(line);
    } catch {
        return replyError(null, -32700, "parse error");
    }
    handle(msg).catch(err => {
        if (msg.id !== undefined) replyError(msg.id, -32603, String(err?.message ?? err));
    });
});
