// Sentence-casing must tidy an entry without vandalising it. Blind
// charAt(0).toUpperCase() turned "iPhone charger" into "IPhone charger".
// Run: node scripts/check-item-text.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The function is module-private, so exercise the real source rather than a copy.
const src = readFileSync(
  new URL("../src/lib/services/lists/listsStore.js", import.meta.url),
  "utf8",
);
const body = src.slice(src.indexOf("function capitalizeFirstWord"));
const fn = new Function(
  `${body.slice(0, body.indexOf("\n}") + 2)}; return capitalizeFirstWord;`,
)();

// Ordinary entries get tidied.
for (const [input, want] of [
  ["milk", "Milk"],
  ["tent pegs", "Tent pegs"],
  ["a4 paper", "A4 paper"],
  ["  ", "  "],
]) {
  assert.equal(
    fn(input),
    want,
    `${JSON.stringify(input)} -> ${JSON.stringify(fn(input))}`,
  );
}

// Words that already know their own shape are left alone.
for (const s of [
  "iPhone charger",
  "eBay parcel",
  "pH strips",
  "iOS update",
  "macOS thing",
]) {
  assert.equal(fn(s), s, `must not touch: ${s} (got ${fn(s)})`);
}

// Already-capitalised input is untouched.
for (const s of ["Milk", "Tent pegs", "ABC"]) {
  assert.equal(fn(s), s);
}

// Verify normalizeItemText preserves "---" and normalizes "-> " portals without stripping.
const normBody = src.slice(
  src.indexOf("function normalizeFreeformText"),
  src.indexOf("function capitalizeFirstWord") +
    body.slice(0, body.indexOf("\n}") + 2).length,
);
const normalizeItemText = new Function(
  `const PRODUCT_LIMITS = { MAX_ITEM_TEXT_LENGTH: 280 }; ${normBody}; return normalizeItemText;`,
)();

assert.equal(normalizeItemText("---"), "---");
assert.equal(normalizeItemText("  ---  "), "---");
assert.equal(normalizeItemText("-> Pink List"), "→ Pink List");
assert.equal(normalizeItemText("- milk"), "Milk");
assert.equal(normalizeItemText("## Produce"), "## Produce");

// M13: Decimal-leading items must NEVER be mutilated as numbered lists
assert.equal(normalizeItemText("1.5 litres of milk"), "1.5 litres of milk");
assert.equal(normalizeItemText("2.5kg flour"), "2.5kg flour");
assert.equal(normalizeItemText("3.14 pie crust"), "3.14 pie crust");
assert.equal(normalizeItemText("1. First item"), "First item");
assert.equal(
  normalizeItemText("And iron tablets", { stripConjunction: false }),
  "And iron tablets",
);

// L6: Grapheme-safe truncation never leaves lone surrogates
const emojiHeavy = "🎸".repeat(300);
const clipped = normalizeItemText(emojiHeavy);
assert.ok(clipped.endsWith("..."));
assert.equal(
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(clipped),
  false,
  "clipped text must not end with an unpaired surrogate",
);

console.log(
  "✓ item text: tidies plain entries, leaves iPhone/eBay/pH/iOS & decimals alone, preserves --- and ->",
);
