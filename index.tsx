/*
 * DiscordMCP, a Vencord user plugin
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { ActiveJoinedThreadsStore, ChannelStore, ConnectedAccountsStore, Constants, FluxDispatcher, GuildStore, PermissionsBits, PermissionStore, ReadStateStore, RelationshipStore, RestAPI, UserStore } from "@webpack/common";

import { clip, extractDeadlines, isSnowflake, newer, rank, shortTime, snowflakeTime, table, timeLeft } from "./utils";

const Native = VencordNative.pluginHelpers.DiscordMCP as PluginNative<typeof import("./native")>;

const LAST_SEEN_KEY = "DiscordMCP_lastSeen";
const AUDIT_KEY = "DiscordMCP_audit";
const KIND: Record<number, string> = { 0: "text", 1: "dm", 3: "group", 5: "news", 10: "thread", 11: "thread", 12: "thread", 15: "forum" };
const DEADLINE_CHANNEL = /announ|news|update|info|assign|task|homework|deadline|schedule/i;
// Default, reply, slash command and context menu messages. Skips joins, pins and other system notices.
const CONTENT_TYPES = new Set([0, 19, 20, 23]);

const settings = definePluginSettings({
    allowWrites: {
        type: OptionType.BOOLEAN,
        description: "Allow the write tools: send, edit, react, mark_read, pin, create_thread and profile",
        default: false
    },
    allowlist: {
        type: OptionType.STRING,
        description: "Comma-separated channel IDs the MCP may read or write. Empty allows every channel you can see.",
        default: ""
    },
    maxChars: {
        type: OptionType.NUMBER,
        description: "Max characters per message in compact output",
        default: 280
    }
});

type Args = Record<string, any>;

let running = false;

const me = () => UserStore.getCurrentUser();
const nameOf = (u: any) => u?.globalName || u?.global_name || u?.username || "?";
const clampN = (v: unknown, def: number, max: number) => Math.min(Math.max(Number.isFinite(+v!) && v != null ? Math.floor(+v!) : def, 1), max);

function channelLabel(c: any): string {
    if (c.name) return c.name;
    if (Array.isArray(c.recipients) && c.recipients.length)
        return c.recipients.map((id: string) => nameOf(UserStore.getUser(id))).join(", ");
    return c.id;
}

function where(c: any) {
    return c.guild_id ? GuildStore.getGuild(c.guild_id)?.name ?? c.guild_id : "DM";
}

function canView(c: any) {
    if (!c.guild_id) return true;
    try {
        return PermissionStore.can(PermissionsBits.VIEW_CHANNEL, c);
    } catch {
        return true;
    }
}

function guildChannels(guildId: string): any[] {
    return (Object.values((ChannelStore as any).getMutableGuildChannelsForGuild(guildId)) as any[])
        .filter(c => KIND[c.type] && canView(c))
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

function allChannels(): any[] {
    return [
        ...(ChannelStore as any).getSortedPrivateChannels(),
        ...GuildStore.getGuildsArray().flatMap(g => guildChannels(g.id))
    ];
}

function allowlist(): Set<string> | null {
    const ids = settings.store.allowlist.split(/[\s,]+/).filter(isSnowflake);
    return ids.length ? new Set(ids) : null;
}

function assertAllowed(channelId: string) {
    const list = allowlist();
    if (list && !list.has(channelId)) throw new Error(`channel ${channelId} is not in the DiscordMCP allowlist`);
}

function ambiguity(input: string, hits: { id: string; label: string; }[]) {
    return new Error(`"${input}" is ambiguous, pass an id: ` + hits.map(h => `${h.id}=${h.label}`).join("; "));
}

// Accepts an id or a name. Writes need a stronger, unique match than reads.
function resolveChannel(input: unknown, strict = false): any {
    const q = String(input ?? "").trim();
    if (!q) throw new Error("channel is required");

    if (isSnowflake(q)) return ChannelStore.getChannel(q) ?? { id: q, name: q, unloaded: true };

    const hits = rank(q, allChannels().map(c => ({ id: c.id, label: channelLabel(c), c })));
    if (!hits.length) throw new Error(`no chat matches "${q}"`);

    const [top, next] = hits;
    if ((next && next.score === top.score) || top.score < (strict ? 85 : 55)) throw ambiguity(q, hits);
    return top.c;
}

// Threads that aren't loaded in the client, archived ones for example, are only known by id.
async function hydrate(c: any) {
    if (!c.unloaded) return c;
    const res = await RestAPI.get({ url: `/channels/${c.id}` }).catch(() => null);
    return res?.body?.id ? res.body : c;
}

function resolveTarget(input: unknown): { guild?: any; channel?: any; } {
    const q = String(input ?? "").trim();
    if (!q) throw new Error("in is required (a server or chat name or id)");

    if (isSnowflake(q)) {
        const guild = GuildStore.getGuild(q);
        if (guild) return { guild };
        const channel = ChannelStore.getChannel(q);
        if (!channel) throw new Error(`no server or chat with id ${q} that you can see. You may have left it.`);
        return { channel };
    }

    const guilds = rank(q, GuildStore.getGuildsArray().map(g => ({ id: g.id, label: g.name, guild: g as any })));
    const chans = rank(q, allChannels().map(c => ({ id: c.id, label: channelLabel(c), channel: c })));
    const best = [...guilds, ...chans].sort((a, b) => b.score - a.score);
    if (!best.length) throw new Error(`nothing matches "${q}"`);
    if (best[1] && best[1].score === best[0].score) throw ambiguity(q, best.slice(0, 5));

    const top = best[0] as any;
    return top.guild ? { guild: top.guild } : { channel: top.channel };
}

function messageText(m: any, max: number, verbose: boolean) {
    let text = m.content ?? "";
    if (!text && m.embeds?.length) text = `[embed: ${m.embeds[0].title ?? m.embeds[0].description ?? "link"}]`;
    if (!text && m.sticker_items?.length) text = `[sticker: ${m.sticker_items[0].name}]`;

    const files = m.attachments ?? [];
    if (files.length) {
        const list = files.map((a: any) => (verbose ? `${a.filename} ${a.url}` : a.filename)).join(", ");
        text += ` [${files.length} file${files.length > 1 ? "s" : ""}: ${list}]`;
    }
    return verbose ? text : clip(text, max);
}

async function fetchMessages(channelId: string, query: Record<string, string | number>): Promise<any[]> {
    const res = await RestAPI.get({ url: Constants.Endpoints.MESSAGES(channelId), query });
    return (res.body as any[]).sort((a, b) => (newer(a.id, b.id) ? 1 : -1));
}

async function lastSeen(): Promise<Record<string, string>> {
    return (await DataStore.get(LAST_SEEN_KEY)) ?? {};
}

async function markSeen(key: string, id: string | undefined) {
    if (!id) return;
    const seen = await lastSeen();
    if (!seen[key] || newer(id, seen[key])) {
        seen[key] = id;
        await DataStore.set(LAST_SEEN_KEY, seen);
    }
}

// Shared by read and digest: honours since_last, before and after, and moves the read marker.
async function readWindow(c: any, args: Args, defLimit: number) {
    const query: Record<string, string | number> = { limit: clampN(args.limit, defLimit, 100) };
    let firstCheck = false;

    if (args.since_last) {
        const seen = (await lastSeen())[c.id];
        if (seen) query.after = seen;
        else firstCheck = true;
    }
    if (args.before) query.before = String(args.before);
    if (args.after) query.after = String(args.after);

    const limit = query.limit as number;
    const raw = await fetchMessages(c.id, query);
    if (!args.before) await markSeen(c.id, raw.at(-1)?.id);

    // System notices are dropped, so page back until limit real messages are found. Only when reading backwards.
    let msgs = raw.filter(m => CONTENT_TYPES.has(m.type ?? 0));
    let page = raw;
    for (let i = 0; i < 2 && !query.after && msgs.length < limit && page.length === limit; i++) {
        page = await fetchMessages(c.id, { limit, before: page[0].id });
        msgs = [...page.filter(m => CONTENT_TYPES.has(m.type ?? 0)), ...msgs];
    }
    return { msgs: msgs.slice(-limit), firstCheck };
}

function requireWrites() {
    if (!settings.store.allowWrites) throw new Error("writes are disabled, enable allowWrites in the DiscordMCP plugin settings");
}

async function audit(op: string, channelId: string, messageId: string) {
    const log: any[] = (await DataStore.get(AUDIT_KEY)) ?? [];
    log.push({ t: new Date().toISOString(), op, ch: channelId, msg: messageId });
    await DataStore.set(AUDIT_KEY, log.slice(-200));
}

function writeTarget(args: Args) {
    requireWrites();
    const c = resolveChannel(args.channel, true);
    assertAllowed(c.id);
    return c;
}

const handlers: Record<string, (args: Args) => Promise<unknown>> = {
    async whoami() {
        const u = me();
        return { id: u.id, user: u.username, name: u.globalName ?? null, writes: settings.store.allowWrites, allowlist: allowlist()?.size ?? "off" };
    },

    async guilds() {
        return table(["id", "name"], GuildStore.getGuildsArray().map(g => [g.id, g.name]));
    },

    async channels({ server }) {
        const t = resolveTarget(server);
        if (!t.guild) throw new Error(`"${server}" is not a server`);
        return table(["id", "name", "kind"], guildChannels(t.guild.id).map(c => [c.id, c.name, KIND[c.type]]));
    },

    async dms({ limit }) {
        const list = (ChannelStore as any).getSortedPrivateChannels().slice(0, clampN(limit, 30, 200));
        return table(["id", "name", "kind", "last"], list.map((c: any) => [
            c.id,
            channelLabel(c),
            KIND[c.type],
            c.lastMessageId ? shortTime(snowflakeTime(c.lastMessageId)) : ""
        ]));
    },

    async resolve({ query }) {
        const q = String(query ?? "");
        const hits = rank(q, [
            ...GuildStore.getGuildsArray().map(g => ({ id: g.id, label: g.name, kind: "server", in: "" })),
            ...allChannels().map(c => ({ id: c.id, label: channelLabel(c), kind: KIND[c.type], in: where(c) }))
        ], 8);
        return table(["id", "name", "kind", "in", "score"], hits.map(h => [h.id, h.label, h.kind, h.in, h.score]));
    },

    async read(args) {
        const c = await hydrate(resolveChannel(args.channel));
        assertAllowed(c.id);

        const max = clampN(args.max_chars, settings.store.maxChars, 4000);
        const { msgs, firstCheck } = await readWindow(c, args, 30);
        return {
            ch: `${channelLabel(c)} (${where(c)})`,
            ...(firstCheck ? { note: "first since_last check, showing latest" } : {}),
            ...table(["id", "t", "by", "text"], msgs.map(m => [m.id, shortTime(m.timestamp), nameOf(m.author), messageText(m, max, !!args.verbose)])),
            older: msgs[0]?.id ?? null
        };
    },

    async search({ query, in: scope, limit, offset, max_chars, verbose }) {
        const q = String(query ?? "").trim();
        if (!q) throw new Error("query is required");

        const t = resolveTarget(scope);
        const guildId = t.guild?.id ?? t.channel?.guild_id;
        if (t.channel) assertAllowed(t.channel.id);

        const url = guildId ? `/guilds/${guildId}/messages/search` : `/channels/${t.channel.id}/messages/search`;
        const params: Record<string, string | number> = { content: q };
        if (guildId && t.channel) params.channel_id = t.channel.id;
        if (offset) params.offset = Math.max(0, Math.floor(+offset) || 0);

        const res = await RestAPI.get({ url, query: params });
        if (res.status === 202 || res.body?.retry_after) return { pending: `search index is building, retry in ${res.body?.retry_after ?? 5}s` };

        const list = allowlist();
        const max = clampN(max_chars, settings.store.maxChars, 4000);
        const hits = (res.body?.messages ?? [])
            .map((group: any) => (Array.isArray(group) ? group.find((m: any) => m.hit) ?? group[0] : group))
            .filter((m: any) => !list || list.has(m.channel_id))
            .slice(0, clampN(limit, 15, 25));

        return {
            total: res.body?.total_results ?? hits.length,
            ...((res.body?.total_results ?? 0) > (+offset || 0) + 25 ? { next_offset: (+offset || 0) + 25 } : {}),
            // verbose adds the channel id, needed to read threads and forum posts that names can't resolve.
            ...table(verbose ? ["id", "t", "ch", "ch_id", "by", "text"] : ["id", "t", "ch", "by", "text"], hits.map((m: any) => {
                const ch = ChannelStore.getChannel(m.channel_id);
                const label = ch ? channelLabel(ch) : m.channel_id;
                return verbose
                    ? [m.id, shortTime(m.timestamp), label, m.channel_id, nameOf(m.author), messageText(m, max, true)]
                    : [m.id, shortTime(m.timestamp), label, nameOf(m.author), messageText(m, max, false)];
            }))
        };
    },

    async mentions({ in: scope, limit, since_last }) {
        const query: Record<string, string | number | boolean> = { limit: clampN(limit, 20, 50), roles: true, everyone: true };
        if (scope) {
            const t = resolveTarget(scope);
            query.guild_id = t.guild?.id ?? t.channel?.guild_id;
        }

        const res = await RestAPI.get({ url: "/users/@me/mentions", query });
        let msgs: any[] = res.body ?? [];

        const key = `mentions:${query.guild_id ?? "all"}`;
        if (since_last) {
            const seen = (await lastSeen())[key];
            if (seen) msgs = msgs.filter(m => newer(m.id, seen));
        }
        await markSeen(key, msgs[0]?.id);

        const list = allowlist();
        const max = settings.store.maxChars;
        return table(["id", "t", "ch", "in", "by", "text"], msgs
            .filter(m => !list || list.has(m.channel_id))
            .map(m => {
                const ch = ChannelStore.getChannel(m.channel_id);
                return [m.id, shortTime(m.timestamp), ch ? channelLabel(ch) : m.channel_id, ch ? where(ch) : "", nameOf(m.author), messageText(m, max, false)];
            }));
    },

    async deadlines({ in: scope, scan, past }) {
        const t = resolveTarget(scope);
        let chans: any[];
        if (t.channel) chans = [t.channel];
        else {
            chans = guildChannels(t.guild.id).filter(c => c.type === 5 || DEADLINE_CHANNEL.test(c.name)).slice(0, 6);
            if (!chans.length) throw new Error("no announcement-like channels found, pass a channel instead");
        }

        const list = allowlist();
        const now = Date.now();
        const items: any[] = [];

        for (const c of chans) {
            if (list && !list.has(c.id)) continue;
            const msgs = await fetchMessages(c.id, { limit: clampN(scan, 100, 100) });
            for (const m of msgs) {
                for (const d of extractDeadlines(m.content ?? "", Date.parse(m.timestamp))) {
                    if (!past && d.due < now) continue;
                    items.push([d.due, timeLeft(d.due, now), c.name ?? channelLabel(c), nameOf(m.author), d.phrase, m.id]);
                }
            }
        }

        items.sort((a, b) => a[0] - b[0]);
        return {
            scanned: chans.map(c => c.name).join(", "),
            ...table(["due", "left", "ch", "by", "line", "msg"], items.map(([due, ...rest]) => [shortTime(due), ...rest]))
        };
    },

    async digest(args) {
        const c = await hydrate(resolveChannel(args.channel));
        assertAllowed(c.id);

        const { msgs, firstCheck } = await readWindow(c, args, 100);
        const myId = me().id;
        const now = Date.now();
        const authors = new Map<string, number>();
        let mentionsMe = 0, everyone = 0, links = 0, files = 0;
        const upcoming: { due: number; phrase: string; }[] = [];

        const scored = msgs.map(m => {
            const name = nameOf(m.author);
            authors.set(name, (authors.get(name) ?? 0) + 1);

            const text = m.content ?? "";
            const tags: string[] = [];
            let s = 0;

            if (m.mentions?.some((u: any) => u.id === myId)) { mentionsMe++; s += 4; tags.push("you"); }
            if (m.mention_everyone) { everyone++; s += 3; tags.push("@everyone"); }
            if (/https?:\/\//.test(text)) links++;
            if (m.attachments?.length) { files += m.attachments.length; s += 1; }

            const due = extractDeadlines(text, Date.parse(m.timestamp)).filter(d => d.due >= now);
            if (due.length) { upcoming.push(...due); s += 4; tags.push("deadline"); }

            const reactions = (m.reactions ?? []).reduce((n: number, r: any) => n + (r.count ?? 0), 0);
            s += Math.min(reactions, 3);
            if (text.length > 200) s += 1;

            return { m, s, tags };
        });

        const highlights = scored.filter(x => x.s > 0).sort((a, b) => b.s - a.s || (newer(a.m.id, b.m.id) ? -1 : 1)).slice(0, clampN(args.highlights, 5, 15));
        upcoming.sort((a, b) => a.due - b.due);

        return {
            ch: `${channelLabel(c)} (${where(c)})`,
            ...(firstCheck ? { note: "first since_last check" } : {}),
            msgs: msgs.length,
            span: msgs.length ? `${shortTime(msgs[0].timestamp)} → ${shortTime(msgs.at(-1).timestamp)}` : "",
            top: [...authors].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, k]) => `${n}:${k}`).join(", "),
            you: mentionsMe,
            everyone,
            links,
            files,
            next_deadline: upcoming[0] ? `${shortTime(upcoming[0].due)} (${timeLeft(upcoming[0].due, now)}) ${upcoming[0].phrase}` : "none",
            ...table(["id", "t", "by", "why", "text"], highlights.map(x => [x.m.id, shortTime(x.m.timestamp), nameOf(x.m.author), x.tags.join("+"), clip(x.m.content ?? "", 200)]))
        };
    },

    async pins({ channel }) {
        const c = await hydrate(resolveChannel(channel));
        assertAllowed(c.id);

        let msgs: any[];
        try {
            const res = await RestAPI.get({ url: `/channels/${c.id}/messages/pins` });
            msgs = (res.body?.items ?? []).map((i: any) => i.message);
        } catch {
            const res = await RestAPI.get({ url: `/channels/${c.id}/pins` });
            msgs = res.body ?? [];
        }

        const max = settings.store.maxChars;
        return table(["id", "t", "by", "text"], msgs.map(m => [m.id, shortTime(m.timestamp), nameOf(m.author), messageText(m, max, false)]));
    },

    async threads({ in: scope }) {
        const t = resolveTarget(scope);
        const found = new Map<string, any>();

        if (t.guild) {
            const byParent = ActiveJoinedThreadsStore.getActiveJoinedThreadsForGuild(t.guild.id) ?? {};
            for (const threads of Object.values(byParent) as any[])
                for (const entry of Object.values(threads) as any[]) found.set(entry.channel.id, entry.channel);
        } else {
            const c = t.channel;
            assertAllowed(c.id);
            for (const thread of (ChannelStore as any).getAllThreadsForParent(c.id) ?? []) found.set(thread.id, thread);

            // Forums list posts through threads/search; text channels keep archived threads separately.
            const res = await (c.type === 15 || c.type === 16
                ? RestAPI.get({ url: `/channels/${c.id}/threads/search`, query: { archived: true, sort_by: "last_message_time", sort_order: "desc", limit: 25 } })
                : RestAPI.get({ url: `/channels/${c.id}/threads/archived/public`, query: { limit: 25 } })
            ).catch(() => null);
            for (const thread of res?.body?.threads ?? []) if (!found.has(thread.id)) found.set(thread.id, thread);
        }

        const rows = [...found.values()]
            .map(th => ({ th, last: th.lastMessageId ?? th.last_message_id ?? th.id }))
            .sort((a, b) => (newer(a.last, b.last) ? -1 : 1))
            .slice(0, 50)
            .map(({ th, last }) => {
                const parent = ChannelStore.getChannel(th.parent_id ?? th.parentId);
                return [th.id, th.name, parent?.name ?? "", shortTime(snowflakeTime(last)), th.messageCount ?? th.message_count ?? ""];
            });
        return table(["id", "name", "in", "last", "msgs"], rows);
    },

    async friends({ blocked }) {
        const ids: string[] = blocked ? RelationshipStore.getBlockedIDs() : RelationshipStore.getFriendIDs();
        return table(["id", "name", "user"], ids.map(id => {
            const u = UserStore.getUser(id);
            return [id, u ? nameOf(u) : "", u?.username ?? ""];
        }));
    },

    // Saves one attachment under ~/.discord-mcp/downloads and returns small images inline.
    async attachment({ channel, message_id, file }) {
        const c = await hydrate(resolveChannel(channel));
        assertAllowed(c.id);
        const id = String(message_id ?? "");
        if (!isSnowflake(id)) throw new Error("message_id is required");

        const res = await RestAPI.get({ url: Constants.Endpoints.MESSAGES(c.id), query: { around: id, limit: 1 } });
        const msg = (res.body as any[]).find(m => m.id === id);
        if (!msg) throw new Error(`message ${id} not found in ${channelLabel(c)}`);

        const files: any[] = msg.attachments ?? [];
        if (!files.length) throw new Error("that message has no attachments");

        const pick = file == null || file === ""
            ? files[0]
            : /^\d+$/.test(String(file)) ? files[+file - 1] : files.find(a => a.filename === String(file));
        if (!pick) throw new Error("no such attachment, files: " + files.map((a, i) => `${i + 1}=${a.filename}`).join(", "));

        return Native.downloadAttachment(pick.url, `${id}-${pick.filename}`, pick.content_type ?? "");
    },

    async connections() {
        return table(["type", "name", "verified"], (ConnectedAccountsStore as any).getAccounts().map((a: any) => [a.type, a.name, a.verified ?? ""]));
    },

    async mark_read(args) {
        const c = writeTarget(args);
        const messageId = ReadStateStore.lastMessageId(c.id) ?? c.lastMessageId;
        if (!messageId) return { read: channelLabel(c), note: "nothing to mark" };

        FluxDispatcher.dispatch({ type: "BULK_ACK", context: "APP", channels: [{ channelId: c.id, messageId, readStateType: 0 }] });
        await audit("mark_read", c.id, messageId);
        return { read: channelLabel(c) };
    },

    async pin(args) {
        const c = writeTarget(args);
        const messageId = String(args.message_id ?? "");
        if (!isSnowflake(messageId)) throw new Error("message_id is required");

        const call = (url: string) => (args.unpin ? RestAPI.del({ url }) : RestAPI.put({ url }));
        await call(`/channels/${c.id}/messages/pins/${messageId}`)
            .catch(() => call(`/channels/${c.id}/pins/${messageId}`));
        await audit(args.unpin ? "unpin" : "pin", c.id, messageId);
        return { [args.unpin ? "unpinned" : "pinned"]: messageId, ch: channelLabel(c) };
    },

    async create_thread(args) {
        const c = writeTarget(args);
        const messageId = String(args.message_id ?? "");
        const name = String(args.name ?? "").trim();
        if (!isSnowflake(messageId)) throw new Error("message_id is required");
        if (!name) throw new Error("name is required");

        const res = await RestAPI.post({
            url: `/channels/${c.id}/messages/${messageId}/threads`,
            body: { name: name.slice(0, 100), auto_archive_duration: 1440 }
        });
        await audit("create_thread", c.id, res.body.id);
        return { thread: res.body.id, name: res.body.name, in: channelLabel(c) };
    },

    // With no arguments this only reads your current profile, so it works with writes off.
    async profile({ display_name, bio, pronouns }) {
        if (display_name == null && bio == null && pronouns == null) {
            const u = me();
            const res = await RestAPI.get({ url: `/users/${u.id}/profile` }).catch(() => null);
            const p = res?.body?.user_profile ?? {};
            return { display_name: u.globalName ?? "", bio: p.bio ?? "", pronouns: p.pronouns ?? "" };
        }

        requireWrites();
        const user: Record<string, string> = {};
        const prof: Record<string, string> = {};
        if (display_name != null) user.global_name = String(display_name).slice(0, 32);
        if (bio != null) prof.bio = String(bio).slice(0, 190);
        if (pronouns != null) prof.pronouns = String(pronouns).slice(0, 40);
        if (!Object.keys(user).length && !Object.keys(prof).length) throw new Error("pass display_name, bio or pronouns");

        if (Object.keys(user).length) await RestAPI.patch({ url: "/users/@me", body: user });
        if (Object.keys(prof).length) await RestAPI.patch({ url: "/users/@me/profile", body: prof });
        await audit("profile", "@me", Object.keys({ ...user, ...prof }).join("+"));
        return { updated: Object.keys({ ...user, ...prof }).join(", ") };
    },

    async send(args) {
        const c = writeTarget(args);
        const text = String(args.text ?? "");
        if (!text.trim()) throw new Error("text is required");
        if (text.length > 2000) throw new Error("text exceeds 2000 characters");

        const body: Record<string, unknown> = { content: text, tts: false };
        if (args.reply_to) body.message_reference = { message_id: String(args.reply_to), channel_id: c.id };

        const res = await RestAPI.post({ url: Constants.Endpoints.MESSAGES(c.id), body });
        await audit("send", c.id, res.body.id);
        return { sent: res.body.id, ch: channelLabel(c), t: shortTime(res.body.timestamp) };
    },

    async edit(args) {
        const c = writeTarget(args);
        const text = String(args.text ?? "");
        if (!text.trim()) throw new Error("text is required");
        if (text.length > 2000) throw new Error("text exceeds 2000 characters");

        const res = await RestAPI.patch({ url: `/channels/${c.id}/messages/${String(args.message_id)}`, body: { content: text } });
        await audit("edit", c.id, res.body.id);
        return { edited: res.body.id, ch: channelLabel(c) };
    },

    async react(args) {
        const c = writeTarget(args);
        const emoji = String(args.emoji ?? "").trim();
        if (!emoji) throw new Error("emoji is required");

        const messageId = String(args.message_id);
        await RestAPI.put({ url: `/channels/${c.id}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me` });
        await audit("react", c.id, messageId);
        return { reacted: emoji, msg: messageId, ch: channelLabel(c) };
    },

    async audit({ limit }) {
        const log: any[] = (await DataStore.get(AUDIT_KEY)) ?? [];
        return table(["t", "op", "ch", "msg"], log.slice(-clampN(limit, 20, 200)).map(e => [shortTime(e.t), e.op, e.ch, e.msg]));
    }
};

async function serveForever() {
    while (running) {
        const req = await Native.pull().catch(() => null);
        if (!req) continue;

        try {
            const handler = handlers[req.op];
            if (!handler) throw new Error(`unknown op: ${req.op}`);
            await Native.respond(req.id, { result: await handler(req.args) });
        } catch (err: any) {
            const message = err?.body?.message ?? (err instanceof Error ? err.message : String(err?.message ?? err));
            await Native.respond(req.id, { error: String(message) });
        }
    }
}

export default definePlugin({
    name: "DiscordMCP",
    description: "Local bridge that lets an MCP client such as Claude read and, if enabled, write in your Discord client.",
    authors: [{ name: "Queryo", id: 717054574007025674n }],
    settings,

    start() {
        running = true;
        Native.start().then(serveForever).catch(err => console.error("[DiscordMCP] failed to start", err));
    },

    stop() {
        running = false;
        Native.stop();
    }
});
