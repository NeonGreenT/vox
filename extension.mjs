// Extension: vox — thin entry.
// A voice-in / voice-out canvas for any Copilot session. /vox brings up a
// single fixed UI on port 4321 and routes spoken turns to the active session.
// All server/registry/proxy detail lives in voice.mjs and friends.

import { joinSession, createCanvas } from "@github/copilot-sdk/extension";
import { createVoice } from "./voice.mjs";
import * as registry from "./registry.mjs";
import { SPEAK_SUMMARY_CONTEXT } from "./turn.mjs";

let voice = null;

const session = await joinSession({
    hooks: {
        handlers: {
            onUserPromptSubmitted: async (input) => {
                if (!voice?.isRunning() || !registry.getSpeakSummary()) return;
                if (String(input?.prompt || "").startsWith("[Vox voice mode")) return;
                return { additionalContext: SPEAK_SUMMARY_CONTEXT };
            },
        },
    },
    canvases: [
        createCanvas({
            id: "vox",
            displayName: "Vox",
            description:
                "Embedded Vox fallback. The standalone app opened by /vox is preferred for full microphone and audio support.",
            open: async () => {
                const url = await voice.start();
                return { title: "Vox", url, status: "Voice in / voice out" };
            },
        }),
    ],
    commands: [
        {
            name: "vox",
            description: "Start Vox voice mode and make this session the active voice target.",
            handler: async () => {
                try {
                    const url = await voice.start();
                    voice.activate();
                    const opened = voice.openApp();
                    if (opened.reused) {
                        session.log?.(`🎙️ Vox: ${voice.name} is now active — reusing the open Vox app window.`);
                    } else if (opened.ok) {
                        session.log?.(`🎙️ Vox: ${voice.name} is now active — opened a ${opened.browser} app window. Tap the orb to talk.`);
                    } else {
                        session.log?.(`🎙️ Vox: ${voice.name} is now active — no Chrome/Edge found for app mode, so open ${url} in your browser.`);
                    }
                } catch (err) {
                    session.log?.(`vox: ${err?.message || err}`);
                }
            },
        },
        {
            name: "vox-stop",
            description: "Stop Vox for this session and release its voice server.",
            handler: async () => {
                voice.stop();
                session.log?.("🎙️ Vox: stopped for this session.");
            },
        },
        {
            name: "vox-speak",
            description: "Toggle spoken-summary mode for both typed and voice replies (/vox-speak [on|off]).",
            handler: async (args) => {
                const arg = String(args || "").trim().toLowerCase();
                const next = arg === "on" ? true : arg === "off" ? false : !registry.getSpeakSummary();
                registry.setSpeakSummary(next);
                session.log?.(`🎙️ Vox: spoken-summary mode ${next ? "ON" : "OFF"} (applies to typed + voice replies).`);
            },
        },
        {
            name: "vox-who",
            description: "List the live Vox sessions and show which one is active.",
            handler: async () => {
                const { active, sessions } = voice.who();
                if (!sessions.length) { session.log?.("🎙️ Vox: no live sessions."); return; }
                const lines = sessions.map((s) => `${s.id === active ? "→" : " "} ${s.name} — ${s.id.slice(0, 8)}`).join("\n");
                session.log?.(`🎙️ Vox sessions:\n${lines}`);
            },
        },
        {
            name: "vox-progress",
            description: "Toggle brief spoken tool progress narration (/vox-progress [on|off]).",
            handler: async (args) => {
                const arg = String(args || "").trim().toLowerCase();
                const next = arg === "on" ? true : arg === "off" ? false : !registry.getProgressNarration();
                registry.setProgressNarration(next);
                session.log?.(`🎙️ Vox: progress narration ${next ? "ON" : "OFF"} (long-running tools only).`);
            },
        },
    ],
});

voice = createVoice(session);

const savedVox = registry.load();
if (savedVox.active === voice.id) {
    await voice.start();
    voice.openApp();
}

// Cleanup on teardown: the CLI stops extensions with SIGTERM (then SIGKILL) on
// exit / session replacement, so releasing the voice server here covers session
// end. (The SDK's onSessionEnd callback hook is rejected by the native runtime.)
for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => { try { voice.stop(); } catch {} process.exit(0); });
}

session.log?.(`🎙️ Vox loaded — run /vox to talk hands-free at ${voice.url}`);
