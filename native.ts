/*
 * DiscordMCP, a Vencord user plugin
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";

const CONFIG_DIR = path.join(os.homedir(), ".discord-mcp");
const CONFIG_FILE = path.join(CONFIG_DIR, "bridge.json");
const REQUEST_TIMEOUT_MS = 20_000;
const PULL_TIMEOUT_MS = 25_000;
const MAX_BODY_BYTES = 64 * 1024;
const DOWNLOAD_DIR = path.join(CONFIG_DIR, "downloads");
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 3.5 * 1024 * 1024;
const ATTACHMENT_HOSTS = /(^|\.)(discordapp\.com|discordapp\.net|discord\.com)$/;
const INLINE_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

interface BridgeRequest {
    id: string;
    op: string;
    args: Record<string, unknown>;
}

type BridgeResponse = { result: unknown; } | { error: string; };

const queue: BridgeRequest[] = [];
const waitingPulls: ((req: BridgeRequest | null) => void)[] = [];
const pending = new Map<string, (res: BridgeResponse) => void>();

let server: http.Server | null = null;
let token = "";

function dispatch(req: BridgeRequest) {
    const waiter = waitingPulls.shift();
    if (waiter) waiter(req);
    else queue.push(req);
}

function send(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
}

function handleQuery(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.headers.origin) return send(res, 403, { error: "browser origins are not allowed" });
    if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: "bad token" });

    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            send(res, 413, { error: "body too large" });
            req.destroy();
            return;
        }
        chunks.push(chunk);
    });
    req.on("end", () => {
        let parsed: { op?: unknown; args?: unknown; };
        try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
        } catch {
            return send(res, 400, { error: "invalid JSON" });
        }
        if (typeof parsed.op !== "string") return send(res, 400, { error: "missing op" });

        const id = crypto.randomUUID();
        const timer = setTimeout(() => {
            pending.delete(id);
            send(res, 504, { error: "Discord client did not answer in time" });
        }, REQUEST_TIMEOUT_MS);

        pending.set(id, out => {
            clearTimeout(timer);
            if ("error" in out) send(res, 500, out);
            else send(res, 200, out);
        });

        dispatch({
            id,
            op: parsed.op,
            args: (parsed.args && typeof parsed.args === "object" ? parsed.args : {}) as Record<string, unknown>
        });
    });
}

function startServer(): Promise<number> {
    return new Promise((resolve, reject) => {
        server = http.createServer((req, res) => {
            if (req.method !== "POST" || req.url !== "/query") return send(res, 404, { error: "not found" });
            handleQuery(req, res);
        });
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server!.address();
            if (!address || typeof address === "string") return reject(new Error("no address"));
            resolve(address.port);
        });
    });
}

export async function start(_: any) {
    if (server) return;

    token = crypto.randomBytes(32).toString("hex");
    const port = await startServer();

    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ port, token }, null, 2), { mode: 0o600 });
}

export async function stop(_: any) {
    server?.close();
    server = null;
    queue.length = 0;
    waitingPulls.length = 0;
    pending.clear();
    if (fs.existsSync(CONFIG_FILE)) fs.unlinkSync(CONFIG_FILE);
}

// Long poll: the renderer waits here until a request arrives or the poll times out.
export async function pull(_: any): Promise<BridgeRequest | null> {
    const queued = queue.shift();
    if (queued) return queued;

    return new Promise(resolve => {
        const waiter = (req: BridgeRequest | null) => {
            clearTimeout(timer);
            resolve(req);
        };
        const timer = setTimeout(() => {
            const idx = waitingPulls.indexOf(waiter);
            if (idx !== -1) waitingPulls.splice(idx, 1);
            resolve(null);
        }, PULL_TIMEOUT_MS);
        waitingPulls.push(waiter);
    });
}

export async function respond(_: any, id: string, response: BridgeResponse) {
    const resolve = pending.get(id);
    if (!resolve) return;
    pending.delete(id);
    resolve(response);
}

// Downloads one attachment from Discord's CDN. Other hosts are refused.
export async function downloadAttachment(_: any, url: string, filename: string, contentType: string) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !ATTACHMENT_HOSTS.test(parsed.hostname)) throw new Error("not a Discord attachment URL");

    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed with ${res.status}`);
    const size = Number(res.headers.get("content-length") ?? 0);
    if (size > MAX_DOWNLOAD_BYTES) throw new Error("attachment is larger than 25 MB");

    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_DOWNLOAD_BYTES) throw new Error("attachment is larger than 25 MB");

    const safeName = path.basename(filename).replace(/[^\w.-]+/g, "_").slice(0, 120);
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
    const filePath = path.join(DOWNLOAD_DIR, safeName);
    fs.writeFileSync(filePath, data);

    const mime = (contentType || res.headers.get("content-type") || "").split(";")[0];
    const inline = INLINE_IMAGE.test(mime) && data.length <= MAX_INLINE_IMAGE_BYTES;
    return {
        file: safeName,
        size: data.length,
        mime,
        path: filePath,
        ...(inline ? { image: { data: data.toString("base64"), mime } } : {})
    };
}
