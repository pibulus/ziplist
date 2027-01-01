// Regression checks for voice transcription error handling, OpenRouter fallback,
// single-banner UI invariant, checked-item reopen on re-add, and starter filtering.
// Run: node scripts/check-voice-and-list-flows.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

// 1. Server /api/gemini classifies 401/UNAUTHENTICATED/ACCESS_TOKEN_TYPE_UNSUPPORTED
//    as invalid-key and lets OpenRouter rescue quota, invalid-key, and unavailable.
const geminiRouteSrc = read("../src/routes/api/gemini/+server.js");
const classifyStart = geminiRouteSrc.indexOf("function getGeminiErrorKind");
const classifyEnd = geminiRouteSrc.indexOf("\nfunction normalizeMimeType");
const getGeminiErrorKind = new Function(
  `${geminiRouteSrc.slice(classifyStart, classifyEnd)}; return getGeminiErrorKind;`,
)();

assert.equal(
  getGeminiErrorKind({
    status: 401,
    message: "ACCESS_TOKEN_TYPE_UNSUPPORTED",
  }),
  "invalid-key",
  "401 ACCESS_TOKEN_TYPE_UNSUPPORTED must classify as invalid-key",
);
assert.equal(
  getGeminiErrorKind({ message: "UNAUTHENTICATED: API key not valid" }),
  "invalid-key",
  "UNAUTHENTICATED must classify as invalid-key",
);
assert.equal(getGeminiErrorKind({ message: "API_KEY_INVALID" }), "invalid-key");
assert.equal(
  getGeminiErrorKind({ status: 429, message: "RESOURCE_EXHAUSTED" }),
  "quota",
);
assert.equal(
  getGeminiErrorKind({ status: 429, message: "Too many" }),
  "rate-limit",
);
assert.equal(
  getGeminiErrorKind({ status: 503, message: "UNAVAILABLE" }),
  "unavailable",
);
assert.match(
  geminiRouteSrc,
  /RESCUABLE_GEMINI_ERRORS[\s\S]*"invalid-key"/,
  "OpenRouter fallback must rescue invalid-key failures",
);

// 2. OpenRouter fallback caps reasoning tokens so Gemini 3.x/4.x models never
//    burn max_tokens on thoughts and return content:null.
const openRouterSrc = read("../src/lib/server/openrouterFallback.js");
assert.match(
  openRouterSrc,
  /reasoning:\s*\{\s*effort:\s*"minimal"\s*\}/,
  "openrouterFallback must set reasoning.effort = minimal",
);

// 3. Single voice status banner invariant (never stack Dismiss + Try again cards)
const storesSrc = read("../src/lib/services/infrastructure/stores.js");
assert.doesNotMatch(
  storesSrc,
  /Transcription error:/,
  "transcriptionActions.setTranscriptionError must not populate a duplicate 'Transcription error:' uiState banner",
);

const mainContainerSrc = read(
  "../src/lib/components/mainPage/MainContainer.svelte",
);
assert.match(
  mainContainerSrc,
  /<VoiceStatusCard/,
  "MainContainer must render unified VoiceStatusCard",
);
assert.doesNotMatch(
  mainContainerSrc,
  /zl-retry-card/,
  "MainContainer must not keep legacy second retry card markup",
);

const livePageSrc = read("../src/routes/live/[roomId]/+page.svelte");
assert.match(
  livePageSrc,
  /<VoiceStatusCard/,
  "Live room page must also render unified VoiceStatusCard",
);
assert.doesNotMatch(
  livePageSrc,
  /disabled=\{false\}/,
  "Live room record button must respect disabled state",
);

// 4. Audio capture safety checks: speech-band energy, suspended/interrupted guard,
//    no fragmented timeslice, and Mascot walkie-talkie click suppression.
const recorderSrc = read("../src/lib/services/audio/audioRecorderService.js");
assert.match(
  recorderSrc,
  /context\.state !== "running"/,
  "Silence auto-stop must never trigger while AudioContext is suspended/interrupted",
);
assert.match(
  recorderSrc,
  /recorder\.start\(\);/,
  "MediaRecorder must start without a fragmented timeslice",
);
const mascotSrc = read("../src/lib/components/ui/Mascot.svelte");
assert.match(
  mascotSrc,
  /swallowNextClick/,
  "Mascot must suppress synthetic click after walkie-talkie hold release",
);

// 5. Checked-item reopen helper preserves id, clears checked/completedAt,
//    stamps checkedAt/updatedAt, merges tags, and reopens subItems.
const listsStoreSrc = read("../src/lib/services/lists/listsStore.js");
const reopenStart = listsStoreSrc.indexOf("function reopenCheckedItem");
const reopenEnd = listsStoreSrc.indexOf("function insertItemsIntoList");
const reopenCheckedItem = new Function(
  "normalizeTags",
  `${listsStoreSrc.slice(reopenStart, reopenEnd)}; return reopenCheckedItem;`,
)((tags) => [...new Set((tags || []).map((t) => String(t).toLowerCase()))]);

const checkedMilk = {
  id: "item-milk-1",
  text: "Milk",
  checked: true,
  completedAt: "2026-12-20T00:00:00.000Z",
  checkedAt: 1000,
  updatedAt: 1000,
  tags: ["dairy"],
  subItems: [{ id: "sub-1", text: "Oat", done: true, updatedAt: 1000 }],
};
const reopenedMilk = reopenCheckedItem(checkedMilk, {
  nowTime: 5000,
  tags: ["groceries"],
});
assert.equal(reopenedMilk.id, "item-milk-1", "reopen must preserve item id");
assert.equal(reopenedMilk.checked, false, "reopen must clear checked flag");
assert.equal(
  reopenedMilk.completedAt,
  undefined,
  "reopen must clear completedAt",
);
assert.equal(
  reopenedMilk.checkedAt,
  5000,
  "reopen must stamp checkedAt for LWW sync",
);
assert.equal(reopenedMilk.updatedAt, 5000);
assert.deepEqual(reopenedMilk.tags, ["dairy", "groceries"]);
assert.equal(
  reopenedMilk.subItems[0].done,
  false,
  "reopen must reset subItems",
);

// 6. Starter tutorial items are excluded from Gemini voice context
const transcriptionSrc = read(
  "../src/lib/services/transcription/transcriptionService.js",
);
assert.match(
  transcriptionSrc,
  /startsWith\("starter-"\)/,
  "transcriptionService must exclude starter-* tutorial items from Gemini context",
);

// 7. Command-only takes (clear list / remove last item) count as real list
//    changes: they must never be reported as an empty take or re-arm a
//    destructive retry.
const listsServiceSrc = read("../src/lib/services/lists/listsService.js");
assert.match(
  listsServiceSrc,
  /commandsApplied:\s*0/,
  "processTranscription summary must count applied commands",
);
assert.match(
  listsServiceSrc,
  /summary\.commandsApplied \+= 1/,
  "processTranscription must increment commandsApplied per applied command",
);
assert.match(
  listsServiceSrc,
  /case "CLEAR_LIST":[\s\S]*?return true;/,
  "CLEAR_LIST must count as an applied command",
);
assert.match(
  listsServiceSrc,
  /case "REMOVE_LAST_ITEM":[\s\S]*?return true;/,
  "REMOVE_LAST_ITEM must count as an applied command when it removes an item",
);
assert.match(
  recorderSrc,
  /\(applied\.commandsApplied \|\| 0\) > 0/,
  "didListChange must treat applied commands as a list change",
);
assert.match(
  recorderSrc,
  /EMPTY_TAKE_MESSAGE/,
  "recorder still carries the empty-take message for genuinely empty takes",
);

console.log(
  "✓ voice & list flow checks passed (Gemini/OpenRouter fallback, single banner, capture guards, checked-item reopen, starter exclusion, command takes)",
);
