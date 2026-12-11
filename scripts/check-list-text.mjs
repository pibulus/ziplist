// Self-check for list text export/import. Run: node scripts/check-list-text.mjs
import assert from "node:assert/strict";
import {
  listToText,
  textToItems,
  splitPastedList,
} from "../src/lib/services/lists/listTextFormat.js";

const list = {
  name: "Shopping",
  items: [
    { text: "milk", checked: false },
    { text: "bread", checked: true },
  ],
};

// Round trip: what we write, we must be able to read back.
const text = listToText(list);
const back = splitPastedList(text);
assert.equal(back.name, "Shopping", "title should survive the round trip");
assert.deepEqual(
  back.items,
  [
    { text: "milk", checked: false },
    { text: "bread", checked: true },
  ],
  "items and their checked state should survive the round trip",
);

// Forgiving on whatever people actually paste.
const messy = `- eggs
* butter
• jam
1. tea
2) coffee
[x] paid rent
[ ] call mum
✓ washed up
   
plain line`;
const items = textToItems(messy);
assert.equal(items.length, 9, `expected 9 items, got ${items.length}`);
assert.deepEqual(
  items.map((i) => i.text),
  [
    "eggs",
    "butter",
    "jam",
    "tea",
    "coffee",
    "paid rent",
    "call mum",
    "washed up",
    "plain line",
  ],
  "every bullet style should strip cleanly",
);
assert.equal(items[5].checked, true, "[x] should read as done");
assert.equal(items[6].checked, false, "[ ] should read as not done");
assert.equal(items[7].checked, true, "✓ should read as done");

// A bare list with no title stays all items.
const bare = splitPastedList("- one\n- two");
assert.equal(bare.name, "", "no title when the first line is an item");
assert.equal(bare.items.length, 2);

// Junk in, empty out.
assert.deepEqual(textToItems(""), []);
assert.deepEqual(textToItems(null), []);
assert.deepEqual(textToItems("   \n  \n"), []);

// 1-level nested sub-items: indented export + round-trip import
const nestedList = {
  name: "Gig Prep",
  items: [
    {
      text: "Audio gear",
      checked: false,
      subItems: [
        { id: "s1", text: "XLR cable", done: true },
        { id: "s2", text: "DI box", done: false },
      ],
    },
    { text: "Setlist", checked: false },
  ],
};
const nestedText = listToText(nestedList);
const nestedBack = splitPastedList(nestedText);
assert.equal(nestedBack.name, "Gig Prep");
assert.equal(nestedBack.items.length, 2);
assert.deepEqual(nestedBack.items[0].subItems, [
  { text: "XLR cable", done: true },
  { text: "DI box", done: false },
]);

// Inline "Title: a, b, c" pattern nests cleanly, while times/URLs stay flat
const inlineParsed = textToItems(
  "Immich cleanup: back up drive, run dedupe, sort albums\nCall Sam at 3:30\nCheck https://ziplist.app",
);
assert.equal(inlineParsed.length, 3);
assert.equal(inlineParsed[0].text, "Immich cleanup");
assert.deepEqual(inlineParsed[0].subItems, [
  { text: "back up drive", done: false },
  { text: "run dedupe", done: false },
  { text: "sort albums", done: false },
]);
assert.equal(inlineParsed[1].subItems, undefined);
assert.equal(inlineParsed[2].subItems, undefined);

// Colon header + indented bullets without a list title stays 1 parent card
const colonIndented = splitPastedList("Audio gear:\n  - cable\n  - stand");
assert.equal(colonIndented.name, "");
assert.equal(colonIndented.items.length, 1);
assert.equal(colonIndented.items[0].text, "Audio gear");
assert.equal(colonIndented.items[0].subItems.length, 2);

// M14: Markdown headings strip cleanly and non-indented trailing-colon titles drop the colon
const mdHeading = splitPastedList("# Shopping\n- milk\n- eggs");
assert.equal(mdHeading.name, "Shopping");
assert.deepEqual(
  mdHeading.items.map((i) => i.text),
  ["milk", "eggs"],
);

const colonTitle = splitPastedList("Shopping:\n- milk\n- eggs");
assert.equal(colonTitle.name, "Shopping");
assert.deepEqual(
  colonTitle.items.map((i) => i.text),
  ["milk", "eggs"],
);

const mdInlineNested = textToItems("# Groceries: milk, eggs, bread");
assert.equal(mdInlineNested.length, 1);
assert.equal(mdInlineNested[0].text, "Groceries");
assert.equal(mdInlineNested[0].subItems.length, 3);

console.log("✓ list text checks passed");
console.log(
  listToText(list)
    .trimEnd()
    .split("\n")
    .map((l) => "  " + l)
    .join("\n"),
);
