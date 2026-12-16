import { sse } from "./http-util.mjs";

export const SPEAK_SUMMARY_CONTEXT = "[Vox voice mode active] Answer normally with full clarity, markdown, or code when helpful, then ALWAYS end your reply with a single Markdown blockquote line starting with \"> 🔊 \" containing a brief, natural 1-3 sentence spoken summary in the user's language (no markdown, lists, or code inside it).";
const VOICE_PROMPT_PLAIN = "[Vox voice mode] The user is talking to you via voice and your reply will be read aloud (code blocks are skipped automatically). Answer naturally and concisely.\n\nUser said: ";
const VOICE_PROMPT_SUMMARY = `${SPEAK_SUMMARY_CONTEXT}\n\nUser said: `;

// Tracks in-flight vox turns. While > 0, the passive /listen broadcaster stays
// quiet, because the vox turn already streams its reply to the browser via /turn.
// Only typed-in-CLI turns (n === 0) get broadcast to be spoken.
export const voxTurn = { n: 0 };

function textFrom(value) {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(textFrom).filter(Boolean).join("");
    if (value && typeof value === "object" && typeof value.text === "string") return value.text;
    return "";
}

export function eventDelta(ev) {
    const data = ev?.data ?? ev;
    return textFrom(data?.deltaContent) || textFrom(data?.delta) || textFrom(data?.text) || textFrom(data?.content);
}

export function subscribe(session, name, handler) {
    const ret = session.on(name, handler);
    return () => {
        if (typeof ret === "function") ret();
        else if (ret && typeof ret.unsubscribe === "function") ret.unsubscribe();
        else if (ret && typeof ret.dispose === "function") ret.dispose();
        else if (typeof session.off === "function") session.off(name, handler);
        else if (typeof session.removeListener === "function") session.removeListener(name, handler);
    };
}

export function extractReply(ev) {
    return textFrom(ev?.data?.content);
}

export function hasToolRequests(ev) {
    return Array.isArray(ev?.data?.toolRequests) && ev.data.toolRequests.length > 0;
}

export function toolStatus(ev) {
    const data = ev?.data ?? ev;
    const toolCallId = String(data?.toolCallId || "");
    return {
        id: toolCallId,
        name: String(data?.toolTitle || data?.toolName || "tool"),
        text: String(data?.progressMessage || "").trim(),
        phase: ev?.type || "",
    };
}

export async function streamTurn(session, text, res, opts = {}) {
    const emit = sse(res);
    const said = String(text ?? "").trim();
    if (!said) {
        emit({ done: true });
        res.end();
        return;
    }

    const voicePrompt = opts.speakSummary === false ? VOICE_PROMPT_PLAIN : VOICE_PROMPT_SUMMARY;
    const prompt = `${voicePrompt}${JSON.stringify(said)}`;
    const mode = opts.mode === "immediate" ? "immediate" : "enqueue";

    // When the agent is already busy, deliver via session.send({ mode }) without
    // blocking on sendAndWait's 60s timeout; the eventual reply streams via /listen.
    if (opts.busy && typeof session.send === "function") {
        try {
            await session.send({ prompt, mode });
            emit({ queued: true, mode, done: true });
        } catch (err) {
            emit({ error: err?.message || String(err), done: true });
        }
        try { res.end(); } catch {}
        return;
    }

    const unsubs = [];
    let finished = false;
    let gotText = false;
    let deltaSeen = false;

    voxTurn.n++; // suppress the passive broadcaster while this vox turn streams

    const finish = (extra = {}) => {
        if (finished) return;
        finished = true;
        voxTurn.n = Math.max(0, voxTurn.n - 1);
        clearTimeout(timer);
        for (const unsub of unsubs.splice(0)) {
            try { unsub(); } catch {}
        }
        emit({ done: true, ...extra });
        try { res.end(); } catch {}
    };

    const timer = setTimeout(() => {
        finish(gotText ? {} : { error: "timeout" });
    }, 180_000);

    res.on("close", () => finish());

    unsubs.push(
        subscribe(session, "assistant.turn_start", () => {
            deltaSeen = false;
        }),
        subscribe(session, "assistant.message_start", () => {
            deltaSeen = false;
        }),
        subscribe(session, "tool.execution_start", (ev) => {
            const status = toolStatus(ev);
            emit({ status: { ...status, active: true } });
        }),
        subscribe(session, "tool.execution_progress", (ev) => {
            const status = toolStatus(ev);
            emit({ status: { ...status, active: true } });
        }),
        subscribe(session, "tool.execution_complete", (ev) => {
            const status = toolStatus(ev);
            emit({ status: { ...status, active: false } });
        }),
        subscribe(session, "assistant.message_delta", (ev) => {
            const delta = eventDelta(ev);
            if (!delta) return;
            gotText = true;
            deltaSeen = true;
            emit({ delta });
        }),
        subscribe(session, "assistant.message", (ev) => {
            if (hasToolRequests(ev)) {
                deltaSeen = false;
                emit({ clear: true });
                return;
            }
            if (!deltaSeen) {
                const delta = extractReply(ev);
                if (delta) {
                    gotText = true;
                    emit({ delta });
                }
            }
            deltaSeen = false;
        }),
        subscribe(session, "session.error", (ev) => {
            const message = ev?.error?.message || ev?.message || String(ev ?? "session error");
            finish({ error: message });
        }),
    );

    try {
        await session.sendAndWait({ prompt }, 180_000);
        finish();
    } catch (err) {
        finish({ error: err?.message || String(err) });
    }
}
