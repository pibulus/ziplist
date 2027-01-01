// ===================================================================
// openrouterFallback.js — the second door, for when the till is empty
// ===================================================================
// Every Gemini-powered app in the fleet draws on ONE prepay balance, and
// Google occasionally invalidates or degrades a key class or upstream node.
// OpenRouter bills a different account entirely, so quota, auth/key, or
// upstream 5xx failures can be rescued by sending the same audio through it.
//
// Still skips client payload errors (400/413/415) — a malformed request isn't
// something a second provider fixes.
//
// Silent when unconfigured: no OPENROUTER_API_KEY means null, and the caller
// shows the honest message it would have shown regardless.

import { env } from "$env/dynamic/private";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const TIMEOUT_MS = 45000;

// OpenRouter wants a bare format name, not a MIME type.
const AUDIO_FORMATS = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

function audioFormat(mimeType = "") {
  return AUDIO_FORMATS[mimeType.toLowerCase().split(";")[0].trim()] ?? "webm";
}

/**
 * Re-run one transcription through OpenRouter. Returns the text, or null if
 * the fallback is unconfigured or fails - it never throws, because it runs
 * inside a catch block that already holds an error worth reporting.
 */
export async function transcribeWithOpenRouter({ prompt, file, mimeType }) {
  const key = env.OPENROUTER_API_KEY;
  if (!key) return null;

  // A rolling alias on purpose (the anti-drift law): OpenRouter resolves "~"
  // aliases to Google's current flash tier, so this cannot rot into a
  // withdrawn dated model. Verified audio-capable 2026-08-23.
  const model = env.OPENROUTER_MODEL ?? "~google/gemini-flash-latest";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const content = [
      { type: "text", text: String(prompt || "").slice(0, 12000) },
    ];
    if (file && typeof file.arrayBuffer === "function") {
      const data = Buffer.from(await file.arrayBuffer()).toString("base64");
      content.push({
        type: "input_audio",
        input_audio: { data, format: audioFormat(mimeType) },
      });
    }
    const response = await fetch(OPENROUTER_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        // so the spend shows up as ZipList in the OpenRouter dashboard
        "HTTP-Referer": env.PUBLIC_APP_URL ?? "https://ziplist.app",
        "X-Title": "ZipList",
      },
      body: JSON.stringify({
        model,
        // Cap hidden reasoning tokens on Gemini 3.x/4.x models routed via
        // OpenRouter — without effort:"minimal", reasoning burns the full
        // max_tokens budget and returns content:null.
        reasoning: { effort: "minimal" },
        messages: [
          {
            role: "user",
            content,
          },
        ],
        temperature: 0.2,
        max_tokens: 2048,
      }),
    });

    if (!response.ok) {
      console.warn(`[openrouter] fallback returned ${response.status}`);
      return null;
    }

    const payload = await response.json();
    const rawContent = payload?.choices?.[0]?.message?.content;
    const text =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) => (typeof part?.text === "string" ? part.text : ""))
              .join("")
          : "";
    if (!text.trim()) return null;

    console.log(
      `[openrouter] rescued a transcription via ${payload.model ?? model}`,
    );
    return text;
  } catch (error) {
    console.warn("[openrouter] fallback failed:", error);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
