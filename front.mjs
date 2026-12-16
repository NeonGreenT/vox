import http from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { PUBLIC_PORT, DIR } from "./config.mjs";
import { listen, readBody } from "./http-util.mjs";
import * as registry from "./registry.mjs";
import { readHistory } from "./store.mjs";

const VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[a-z]+)?-[A-Za-z0-9]+Neural$/;
const DEFAULT_VOICE = {
    en: "en-US-AvaMultilingualNeural",
    de: "de-DE-SeraphinaMultilingualNeural",
    fr: "fr-FR-VivienneMultilingualNeural",
    es: "es-ES-ElviraNeural",
    it: "it-IT-GiuseppeMultilingualNeural",
    pt: "pt-BR-ThalitaMultilingualNeural",
    nl: "nl-NL-ColetteNeural",
    pl: "pl-PL-ZofiaNeural",
    ja: "ja-JP-NanamiNeural",
    ko: "ko-KR-HyunsuMultilingualNeural",
    zh: "zh-CN-XiaoxiaoNeural",
};

let ttsProc = null, ttsBuf = "", ttsSeq = 0;
const ttsPending = new Map();

function stopTtsWorker() {
    if (ttsProc) { try { ttsProc.kill(); } catch {} ttsProc = null; }
    for (const { reject } of ttsPending.values()) reject(new Error("worker stopped"));
    ttsPending.clear();
}

function getTtsWorker() {
    if (ttsProc && !ttsProc.killed) return ttsProc;
    const py = process.env.VOX_PYTHON || (process.platform === "win32" ? "python" : "python3");
    const child = spawn(py, ["-u", join(DIR, "tts-worker.py")], {
        stdio: ["pipe", "pipe", "ignore"],
        env: { ...process.env, PYTHONUTF8: "1" },
        windowsHide: true,
    });
    ttsProc = child;
    ttsBuf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        ttsBuf += chunk;
        let nl;
        while ((nl = ttsBuf.indexOf("\n")) >= 0) {
            const line = ttsBuf.slice(0, nl).trim();
            ttsBuf = ttsBuf.slice(nl + 1);
            if (!line) continue;
            try {
                const msg = JSON.parse(line);
                const p = ttsPending.get(msg.id);
                if (!p) continue;
                if (msg.chunk) p.chunk(Buffer.from(msg.chunk, "base64"));
                else if (msg.done) { ttsPending.delete(msg.id); p.done(); }
                else { ttsPending.delete(msg.id); p.reject(new Error(msg.error || "tts failed")); }
            } catch {}
        }
    });
    const reset = () => {
        if (ttsProc === child) ttsProc = null;
        for (const { reject } of ttsPending.values()) reject(new Error("worker exited"));
        ttsPending.clear();
    };
    child.stdin.on("error", () => {});
    child.on("error", reset);
    child.on("close", reset);
    return child;
}

function synthTts(text, voice, rate, { chunk, done, res }) {
    const id = ++ttsSeq;
    const proc = getTtsWorker();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ttsPending.delete(id);
            try { proc.stdin.write(JSON.stringify({ cancel: id }) + "\n"); } catch {}
            reject(new Error("tts timeout"));
        }, 20_000);
        const onClose = () => {
            if (!ttsPending.delete(id)) return;
            clearTimeout(timer);
            try { proc.stdin.write(JSON.stringify({ cancel: id }) + "\n"); } catch {}
            resolve();
        };
        res?.on("close", onClose);
        ttsPending.set(id, {
            chunk,
            done: () => { clearTimeout(timer); res?.off("close", onClose); done(); resolve(); },
            reject: (e) => { clearTimeout(timer); res?.off("close", onClose); reject(e); },
        });
        proc.stdin.write(JSON.stringify({ id, text, voice, rate }) + "\n");
    });
}

// Changes every time the front (re)starts — i.e. every redeploy/reload. The window
// records the first value it sees and reloads itself when it changes, so an open app
// window always ends up running the freshly served JS instead of stale code.
const BOOT = Date.now();

function sendJson(res, status, obj) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
}

async function readJson(req) {
    const raw = await readBody(req);
    if (!raw.trim()) return {};
    return JSON.parse(raw);
}

function pipeTurn(session, body, res) {
    const upstream = http.request(
        {
            hostname: "127.0.0.1",
            port: session.internalPort,
            path: "/turn",
            method: "POST",
            headers: { "Content-Type": "application/json" },
        },
        (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
            proxyRes.pipe(res);
        },
    );

    upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "session unavailable" }));
    });
    upstream.end(JSON.stringify(body));
}

const SSE_HEADERS = {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
};

// Keep an SSE socket open even when there's no target session yet, so the browser
// EventSource doesn't reconnect-storm; it reconnects with a session once one exists.
function idleListen(res) {
    res.writeHead(200, SSE_HEADERS);
    res.write(": vox-listen idle\n\n");
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 25_000);
    res.on("close", () => clearInterval(ping));
}

function pipeListen(session, res, surface) {
    const upstream = http.request(
        { hostname: "127.0.0.1", port: session.internalPort, path: `/listen?surface=${encodeURIComponent(surface)}`, method: "GET" },
        (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
            proxyRes.pipe(res);
        },
    );
    upstream.on("error", () => { try { res.end(); } catch {} });
    res.on("close", () => { try { upstream.destroy(); } catch {} });
    upstream.end();
}

export async function ensureFront({ selfId, selfInternalPort, servePage, localTurn, localListen }) {
    const server = http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");

            if (req.method === "GET" && url.pathname === "/") {
                servePage(res);
                return;
            }

            if (req.method === "GET" && url.pathname === "/sessions") {
                sendJson(res, 200, { ...registry.list(), ver: BOOT });
                return;
            }

            // Full prior conversation for a session, read from the CLI's own store,
            // so the transcript shows everything that happened before Vox attached.
            if (req.method === "GET" && url.pathname === "/history") {
                const sid = url.searchParams.get("session") || registry.list().active || "";
                const turns = await readHistory(sid);
                sendJson(res, 200, { session: sid, turns });
                return;
            }

            // SSE channel that speaks assistant replies from typed CLI turns.
            if (req.method === "GET" && url.pathname === "/listen") {
                const listed = registry.list();
                const target = url.searchParams.get("session") || listed.active;
                if (!target) { idleListen(res); return; }
                const surface = url.searchParams.get("surface") || "canvas";
                if (target === selfId) { localListen(res, surface); return; }
                const r = registry.load();
                const session = r.sessions[target];
                if (!session) { idleListen(res); return; }
                pipeListen(session, res, surface);
                return;
            }

            if (req.method === "POST" && url.pathname === "/select") {
                const body = await readJson(req);
                const active = registry.setActive(body.session);
                sendJson(res, 200, { active });
                return;
            }

            if (req.method === "POST" && url.pathname === "/prefs") {
                const body = await readJson(req);
                if (typeof body.speakSummary === "boolean") {
                    registry.setSpeakSummary(body.speakSummary);
                }
                if (typeof body.progressNarration === "boolean") {
                    registry.setProgressNarration(body.progressNarration);
                }
                sendJson(res, 200, {
                    speakSummary: registry.getSpeakSummary(),
                    progressNarration: registry.getProgressNarration(),
                });
                return;
            }

            if (req.method === "POST" && url.pathname === "/turn") {
                const body = await readJson(req);
                const listed = registry.list();
                const target = body.session || listed.active;
                if (!target) {
                    sendJson(res, 404, { error: "no active session" });
                    return;
                }
                if (target === selfId) {
                    await localTurn(body.text, res, { mode: body.mode, speakSummary: body.speakSummary });
                    return;
                }

                const r = registry.load();
                const session = r.sessions[target];
                if (!session) {
                    sendJson(res, 404, { error: "session not found" });
                    return;
                }
                pipeTurn(session, body, res);
                return;
            }

            if ((req.method === "POST" || req.method === "GET") && url.pathname === "/tts") {
                const body = req.method === "GET"
                    ? Object.fromEntries(url.searchParams)
                    : await readJson(req);
                const text = String(body.text || "").trim().slice(0, 2000);
                if (!text) { sendJson(res, 400, { error: "empty text" }); return; }
                const prefix = String(body.lang || "en-US").toLowerCase().split("-")[0];
                const fallback = DEFAULT_VOICE[prefix] || DEFAULT_VOICE.en;
                const voice = typeof body.voice === "string" && VOICE_RE.test(body.voice) ? body.voice : fallback;
                const rNum = Number(body.rate);
                const clamped = Number.isFinite(rNum) ? Math.min(2.5, Math.max(0.5, rNum)) : 1.25;
                const pct = Math.round((clamped - 1) * 100);
                const rate = `${pct >= 0 ? "+" : ""}${pct}%`;
                try {
                    res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
                    await synthTts(text, voice, rate, {
                        res,
                        chunk: (audio) => { if (!res.destroyed) res.write(audio); },
                        done: () => { if (!res.destroyed) res.end(); },
                    });
                } catch {
                    if (!res.headersSent) sendJson(res, 502, { error: "tts failed" });
                    else if (!res.destroyed) res.end();
                }
                return;
            }

            sendJson(res, 404, { error: "not found" });
        } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
    });

    try {
        await listen(server, PUBLIC_PORT);
        getTtsWorker().stdin.write(JSON.stringify({
            id: "warm",
            text: "Hallo.",
            voice: DEFAULT_VOICE.de,
            rate: "+0%",
            warm: true,
        }) + "\n");
    } catch (err) {
        server.close();
        if (err?.code === "EADDRINUSE") return { hosting: false };
        throw err;
    }

    registry.setFront(process.pid);
    return { server, hosting: true };
}

export function closeFront(state) {
    stopTtsWorker();
    state?.server?.close();
}
