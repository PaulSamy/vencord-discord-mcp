/*
 * DiscordMCP, a Vencord user plugin
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface Candidate {
    id: string;
    label: string;
    [key: string]: unknown;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DEADLINE_WORDS = /\b(deadline|due|until|before|by|closes?|expires?|last day|submit|register|registration|ends?)\b/i;

export const isSnowflake = (s: string) => /^\d{17,20}$/.test(s);

// Strips decorations like "┆﹒roles﹒market﹒" and emoji so names compare cleanly.
export function normalize(s: string) {
    return s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function score(query: string, label: string) {
    const q = normalize(query);
    const l = normalize(label);
    if (!q || !l) return 0;
    if (l === q) return 100;
    if (l.startsWith(q)) return 85;
    if (l.split(" ").some(w => w.startsWith(q))) return 70;
    if (l.includes(q)) return 55;

    let i = 0;
    for (const ch of l) if (ch === q[i]) i++;
    return i === q.length ? 25 : 0;
}

export function rank<T extends Candidate>(query: string, items: T[], max = 5) {
    return items
        .map(item => ({ ...item, score: score(query, item.label) }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, max);
}

export function clip(text: string, max: number) {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

// UTC "MM-DD HH:MM", the year is added only when it differs from the current one.
export function shortTime(iso: string | number, now = new Date()) {
    const d = new Date(iso);
    const p = (n: number) => String(n).padStart(2, "0");
    const base = `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
    return d.getUTCFullYear() === now.getUTCFullYear() ? base : `${d.getUTCFullYear()}-${base}`;
}

export function timeLeft(due: number, now = Date.now()) {
    const diff = due - now;
    const abs = Math.abs(diff);
    const d = Math.floor(abs / 86_400_000);
    const h = Math.floor((abs % 86_400_000) / 3_600_000);
    const m = Math.floor((abs % 3_600_000) / 60_000);
    const span = d ? `${d}d${h}h` : h ? `${h}h${m}m` : `${m}m`;
    return diff >= 0 ? span : `past ${span}`;
}

function parseClock(text: string) {
    const m24 = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (m24) return { h: +m24[1], m: +m24[2] };
    const m12 = text.match(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/i);
    if (m12) return { h: (+m12[1] % 12) + (m12[3].toLowerCase() === "pm" ? 12 : 0), m: +(m12[2] ?? 0) };
    return null;
}

// Picks the year that puts the date closest after the message was posted.
function resolveYear(month: number, day: number, postedAt: number, explicit?: number) {
    if (explicit) return explicit;
    const posted = new Date(postedAt);
    const y = posted.getUTCFullYear();
    return Date.UTC(y, month, day) < postedAt - 7 * 86_400_000 ? y + 1 : y;
}

export interface Deadline {
    due: number;
    phrase: string;
}

// Finds deadlines in a message: absolute dates ("December 13 at 13:00 UTC", "13 Dec")
// and relative windows ("you have 24 hours"), measured from the post time.
export function extractDeadlines(text: string, postedAt: number): Deadline[] {
    if (!DEADLINE_WORDS.test(text) && !/\bhours?\b/i.test(text)) return [];

    const found: Deadline[] = [];
    const lines = text.split(/\n+/);

    for (const line of lines) {
        const hasWord = DEADLINE_WORDS.test(line);

        const md = new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`, "i").exec(line);
        const dm = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}(?:,?\\s+(\\d{4}))?`, "i").exec(line);
        const hit = md
            ? { month: md[1], day: +md[2], year: md[3] ? +md[3] : undefined }
            : dm ? { month: dm[2], day: +dm[1], year: dm[3] ? +dm[3] : undefined } : null;

        if (hit && hasWord && hit.day >= 1 && hit.day <= 31) {
            const month = MONTHS.indexOf(hit.month.slice(0, 3).toLowerCase());
            const year = resolveYear(month, hit.day, postedAt, hit.year);
            const clock = parseClock(line);
            const due = Date.UTC(year, month, hit.day, clock?.h ?? 23, clock?.m ?? 59);
            found.push({ due, phrase: clip(line, 140) });
            continue;
        }

        const rel = line.match(/\b(\d{1,3})\s*(hours?|hrs?|days?)\b/i);
        if (rel && (hasWord || /\bhave\b|\bwithin\b|\bfrom\b/i.test(line))) {
            const n = +rel[1];
            const ms = /^d/i.test(rel[2]) ? n * 86_400_000 : n * 3_600_000;
            found.push({ due: postedAt + ms, phrase: clip(line, 140) });
        }
    }

    return found;
}

export interface Table {
    cols: string[];
    rows: unknown[][];
}

export const table = (cols: string[], rows: unknown[][]): Table => ({ cols, rows });

// Discord snowflakes encode their creation time.
export const snowflakeTime = (id: string) => Number((BigInt(id) >> 22n) + 1420070400000n);

export const newer = (a: string, b: string) => BigInt(a) > BigInt(b);
