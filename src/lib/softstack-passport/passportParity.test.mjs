import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  cardSeedFor,
  codeInput,
  deriveLegacyPhrase,
  formatCode,
  generateMemberIdentity,
  getSyncRoomId,
  idInput,
  normalizeCode,
  normalizeStamps,
  parseFourWordPasskey,
  PASSPHRASE_ENTROPY_BITS,
  phraseFromHash,
  phraseInput,
  PREVIEW_PHRASE,
  PREVIEW_SEED,
  renderMembershipCard,
  selectSkin,
  WORDS,
} from "./index.js";

const EXPECTED_MANIFEST_SHA256 = "09f44f233928e9ea59e1d6cc73b098f69e718cb2fbd4f947368bd46756ce4c7c";

const vectors = JSON.parse(
  readFileSync(new URL("./test-vectors.json", import.meta.url), "utf8"),
);
const manifestBytes = readFileSync(
  new URL("./manifest.json", import.meta.url),
);
const manifest = JSON.parse(manifestBytes.toString("utf8"));

assert.equal(WORDS.length, 4096);
assert.equal(new Set(WORDS).size, 4096);
assert.ok(PASSPHRASE_ENTROPY_BITS >= 44, "Passphrase entropy below 44 bits");
assert.equal(PASSPHRASE_ENTROPY_BITS, 48);

const phraseDigest = createHmac("sha256", vectors.secret)
  .update(phraseInput(vectors.seed))
  .digest("hex");
const phrase = phraseFromHash(phraseDigest);
assert.equal(phrase, vectors.phrase);

const digest = createHmac("sha256", vectors.secret)
  .update(codeInput(phrase))
  .digest("hex")
  .toUpperCase();
assert.equal(formatCode(digest.slice(0, 12)), vectors.code);
assert.equal(normalizeCode(vectors.code.toLowerCase()), vectors.code);

// Storage arm vaultHash stays strictly decoupled from visual cardSeed.
const vaultHash = createHash("sha256")
  .update(idInput(vectors.code))
  .digest("hex");
assert.equal(vaultHash, vectors.vaultHash);

// Phrase-First identity: same 4 words -> same person & skin everywhere.
const cardSeed = cardSeedFor(vectors.phrase);
assert.equal(cardSeed, vectors.cardSeed);
assert.equal(getSyncRoomId(vectors.phrase), vectors.syncRoomId);

const identity = generateMemberIdentity(vaultHash, vectors.code, {
  phrase: vectors.phrase,
});
assert.equal(identity.name, vectors.identity.name);
assert.equal(identity.phrase, vectors.identity.phrase);
assert.equal(identity.initials, vectors.identity.initials);
assert.equal(identity.cardSeed, vectors.cardSeed);

// Legacy helper still produces deterministic fallback when no phrase exists.
const legacyIdentity = generateMemberIdentity(
  vectors.legacy.vaultHash,
  vectors.legacy.code,
);
assert.equal(legacyIdentity.name, vectors.legacy.name);
assert.equal(
  deriveLegacyPhrase(vectors.legacy.vaultHash),
  vectors.legacy.phrase,
);

// One wrong word fails cleanly in < 50ms.
const t0 = performance.now();
assert.equal(parseFourWordPasskey(vectors.phrase)?.phrase, vectors.phrase);
assert.equal(
  parseFourWordPasskey("umbra-scanner-amplify-notawordinbank"),
  null,
);
assert.ok(performance.now() - t0 < 50);

// Phrase-First skin & palette.
const skin = selectSkin(cardSeed);
assert.equal(skin.name, vectors.card.skin);
assert.equal(skin.palette.name, vectors.card.palette);
assert.deepEqual(skin.choices, vectors.card.choices);

// Preview specimen: front-only, ZERO QR, ZERO flip, ZERO back plate.
assert.equal(PREVIEW_PHRASE, vectors.preview.phrase);
assert.equal(PREVIEW_SEED, vectors.preview.seed);
const previewIdentity = generateMemberIdentity("", "", {
  phrase: PREVIEW_PHRASE,
});
assert.equal(previewIdentity.name, vectors.preview.name);
const previewSkin = selectSkin(PREVIEW_SEED);
assert.equal(previewSkin.palette.name, vectors.preview.palette);
const previewHtml = renderMembershipCard({
  identity: previewIdentity,
  skin: previewSkin,
  appName: "ZipList",
  appSlug: "ziplist",
  isPreview: true,
  qrImageUrl: "data:image/png;base64,SHOULD_NOT_RENDER",
});
assert.match(previewHtml, /is-preview/);
assert.match(previewHtml, /Sample card · Shuffle look/);
assert.match(previewHtml, />Pastel Gecko<\/p>/);
assert.ok(!previewHtml.includes("SHOULD_NOT_RENDER"), "Preview leaked QR");
assert.ok(!previewHtml.includes("passport-flip-btn"), "Preview leaked flip button");
assert.ok(!previewHtml.includes("passport-card-back"), "Preview leaked back face");

// Unlocked Passport v2 card: collectible faces carry no key material; Pair device is deliberate.
const unlockedHtml = renderMembershipCard({
  identity,
  skin,
  appName: "ZipList",
  appSlug: "ziplist",
  qrImageUrl: "data:image/png;base64,AAAA",
  termLabel: "GOOD TIL DEC 2027",
  statusLabel: "LINKED · 2 DEVICES",
  stamps: ["ziplist", "talktype"],
});
assert.match(unlockedHtml, /data-passport-flip="front"/);
assert.match(unlockedHtml, /role="group"/);
assert.ok(!unlockedHtml.includes('role="button"'), "Nested role=button regression");
assert.match(unlockedHtml, /data-passport-name="Misty Ibis"/);
assert.match(unlockedHtml, />Misty Ibis<\/p>/);
assert.ok(!unlockedHtml.includes("umbra-scanner-amplify-cosmos"), "Phrase leaked onto collectible faces");
assert.match(unlockedHtml, /GOOD TIL DEC 2027 · LINKED · 2 DEVICES/);
assert.match(unlockedHtml, /passport-emv-chip/);
assert.match(unlockedHtml, /passport-flip-btn/);
assert.match(unlockedHtml, /aria-hidden="true" inert data-passport-card-back/);
assert.ok(!unlockedHtml.includes("data:image/png;base64,AAAA"), "QR leaked onto collectible faces");
assert.match(unlockedHtml, /data-passport-pair-toggle/);
assert.match(unlockedHtml, /data-passport-pair-panel/);
assert.match(unlockedHtml, /data-stamp="ziplist"/);
assert.match(unlockedHtml, /data-stamp="talktype"/);
assert.ok(!unlockedHtml.includes('data-stamp="qrbuddy"'), "Unearned stamp leaked");
assert.ok(!unlockedHtml.includes("SS-FA39"), "SS- code leaked onto UI card");
assert.ok(!unlockedHtml.includes("•••••"), "Masked dots regressed");

// Earned-only stamps normalization.
assert.deepEqual(normalizeStamps(["talktype", "ziplist", "talktype"]), [
  "ziplist",
  "talktype",
]);

// Longest-phrase stress vector (four 10-char bank words = 43 chars).
const longestIdentity = generateMemberIdentity("", "", {
  phrase: vectors.longest.phrase,
});
assert.equal(longestIdentity.name, vectors.longest.name);
assert.equal(cardSeedFor(vectors.longest.phrase), vectors.longest.seed);

const actualManifestHash = createHash("sha256")
  .update(manifestBytes)
  .digest("hex");
assert.equal(
  actualManifestHash,
  EXPECTED_MANIFEST_SHA256,
  "manifest.json SHA-256 drifted from pinned canonical hash",
);

for (const [file, expected] of Object.entries(manifest.files)) {
  const actual = createHash("sha256")
    .update(readFileSync(new URL(`./${file}`, import.meta.url)))
    .digest("hex");
  assert.equal(
    actual,
    expected,
    `${file} drifted from the canonical passport module`,
  );
}

console.log("✓ SoftStack Passport v2 vector, card and vendored hashes match");
