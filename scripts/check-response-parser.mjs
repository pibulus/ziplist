// Behavioural checks for the model-response parser edge cases.
import assert from "node:assert/strict";
import { parseModelResponse } from "../src/lib/services/transcription/responseParser.js";

// Root JSON array must parse as items, not fall through to the line parser.
const arr = parseModelResponse('["Milk","Eggs"]');
assert.deepEqual(arr.items, ["Milk", "Eggs"], "root array parses as items");

// Angle-bracket text inside JSON must not be stripped.
const email = parseModelResponse(
  '{"items":["Email <bob@example.com>"],"complete":[]}',
);
assert.deepEqual(
  email.items,
  ["Email <bob@example.com>"],
  "angle-bracket content survives JSON parsing",
);

// Prose starting with "[" (empty checkbox / annotation) still splits into items.
const checklist = parseModelResponse("[ ] Buy milk\n[ ] Call mum");
assert.ok(
  checklist.items.length >= 1 &&
    checklist.items.some((item) => /Buy milk/i.test(item)),
  "bracketed prose is parsed as text, not treated as structured JSON",
);
const annotation = parseModelResponse("[laughter] pick up milk");
assert.ok(
  annotation.items.length >= 1,
  "annotation-prefixed prose yields items",
);

console.log("✓ response parser edge cases passed");
