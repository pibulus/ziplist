// ═══════════════════════════════════════════════════════════════════════════
// 📋 listTextFormat — a list as plain text, and back again
// ═══════════════════════════════════════════════════════════════════════════
// Export/import that works with anything: Notes, Messages, a whiteboard photo
// you retyped, someone else's shopping list pasted out of an email.
//
// Deliberately NOT listParser: that one reads speech, where items arrive as
// comma-and-"and" separated prose. Pasted text is newline-separated with
// bullets and checkboxes, so it gets its own tiny reader rather than teaching
// the speech parser a second grammar.

const CHECKED_MARKS = ["[x]", "[X]", "[✓]", "✓", "✔", "☑"];

/** A list as a markdown checklist — pastes readably into basically anything. */
export function listToText(list) {
  if (!list?.items?.length) return `${list?.name || "List"}\n`;

  const lines = [];
  for (const item of list.items) {
    lines.push(`- [${item.checked ? "x" : " "}] ${item.text}`);
    if (Array.isArray(item.subItems) && item.subItems.length > 0) {
      for (const sub of item.subItems) {
        if (!sub?.text) continue;
        lines.push(`  - [${sub.done ? "x" : " "}] ${sub.text}`);
      }
    }
  }
  return `${list.name || "List"}\n${lines.join("\n")}\n`;
}

/**
 * Parse inline "Title: step 1, step 2, step 3" phrasing into a 1-level parent
 * card with sub-items. Guards carefully against URLs, times (3:30), sections,
 * and portals so ordinary text with colons is left alone.
 */
export function parseParentWithSteps(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(?:##|→|->)/.test(trimmed)) return null;
  if (/https?:\/\//i.test(trimmed)) return null;

  const colonIdx = trimmed.indexOf(": ");
  if (colonIdx <= 0 || colonIdx > 80) return null;

  const parentText = trimmed.slice(0, colonIdx).trim();
  const rest = trimmed.slice(colonIdx + 2).trim();
  if (!parentText || !rest) return null;

  // Require at least two comma/semicolon-separated steps so "Note: remember keys"
  // stays a flat item while "Audio gear: cable, adapter, stand" nests cleanly.
  const rawSteps = rest
    .split(/\s*(?:,|;)\s+/)
    .map((s) => s.replace(/^(?:and|&)\s+/i, "").trim())
    .filter(Boolean);

  if (rawSteps.length < 2) return null;

  return {
    text: parentText,
    subItems: rawSteps.map((step) => ({ text: step, done: false })),
  };
}

function clipGraphemes(text, maxGraphemes) {
  if (!text) return "";
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const parts = [];
    let count = 0;
    for (const { segment } of seg.segment(text)) {
      if (count >= maxGraphemes) break;
      parts.push(segment);
      count += 1;
    }
    return parts.join("");
  }
  return Array.from(text).slice(0, maxGraphemes).join("");
}

function parseLineContent(rawLine) {
  let line = rawLine.trim();
  if (!line) return null;

  // Strip a leading bullet or numbering: -, *, •, –, 1., 1)
  line = line.replace(/^([-*•–—]|\d+[.)])\s+/, "");

  // Strip Markdown headings (# Title, ### Subheading) while leaving ZipList's
  // own "## Section" divider syntax intact.
  line = line.replace(/^(?:#(?!#)|#{3,6})\s+/, "");

  // Checkbox state, if the line carries one.
  let checked = false;
  const boxMatch = line.match(/^\[( |x|X|✓)\]\s*/);
  if (boxMatch) {
    checked = boxMatch[1].toLowerCase() === "x" || boxMatch[1] === "✓";
    line = line.slice(boxMatch[0].length);
  } else {
    for (const mark of CHECKED_MARKS) {
      if (line.startsWith(`${mark} `)) {
        checked = true;
        line = line.slice(mark.length + 1);
        break;
      }
    }
  }

  line = line.trim();
  return line ? { text: line, checked } : null;
}

/**
 * Read pasted text back into items. Forgiving on purpose — people paste
 * hyphens, asterisks, "1." numbering, emoji bullets, checkbox marks, indented
 * sub-items (2+ spaces or tab), and "Parent: step 1, step 2" lines.
 * Hard-capped at 1 level deep.
 */
export function textToItems(text) {
  if (!text || typeof text !== "string") return [];

  const rawLines = text.split(/\r?\n/);
  const items = [];

  for (const raw of rawLines) {
    if (!raw.trim()) continue;
    const isIndented = /^(?:\t| {2,})/.test(raw);
    const parsed = parseLineContent(raw);
    if (!parsed) continue;

    if (isIndented && items.length > 0) {
      const parent = items[items.length - 1];
      if (!parent.subItems) parent.subItems = [];
      if (parent.subItems.length < 25) {
        parent.subItems.push({ text: parsed.text, done: parsed.checked });
      }
      continue;
    }

    // Inline "Title: a, b, c" shorthand creates a 1-level parent + sub-items
    const inlineNested = parseParentWithSteps(parsed.text);
    if (inlineNested) {
      items.push({
        text: inlineNested.text,
        checked: parsed.checked,
        subItems: inlineNested.subItems.map((s) => ({
          text: s.text,
          done: parsed.checked || s.done,
        })),
      });
      continue;
    }

    // Strip a trailing lone colon on a parent header when indented steps follow
    items.push({ text: parsed.text, checked: parsed.checked });
  }

  // Clean trailing colon off any parent that actually collected indented sub-items
  for (const item of items) {
    if (item.subItems?.length && item.text.endsWith(":")) {
      const stripped = item.text.slice(0, -1).trim();
      if (stripped) item.text = stripped;
    }
  }

  return items;
}

/**
 * A pasted block often leads with the list's own name — a first line with no
 * bullet, followed by bulleted ones. Treat that as the title, not an item.
 * Exception: if the second line is indented under line 1 (e.g. "Audio gear:\n  - cable"),
 * line 1 is a parent card, NOT the list title!
 */
export function splitPastedList(text) {
  const lines = (text || "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return { name: "", items: textToItems(text) };

  const firstTrimmed = lines[0].trim();
  const secondIsIndented = /^(?:\t| {2,})/.test(lines[1]);
  if (secondIsIndented) {
    return { name: "", items: textToItems(text) };
  }

  const firstLooksLikeItem = /^([-*•–—]|\d+[.)]|\[)/.test(firstTrimmed);
  const restAreItems = lines
    .slice(1)
    .some((l) => /^([-*•–—]|\d+[.)]|\[)/.test(l.trim()));

  if (!firstLooksLikeItem && restAreItems) {
    const cleanTitle = firstTrimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/:+$/, "")
      .trim();
    if (cleanTitle) {
      return {
        name: clipGraphemes(cleanTitle, 60),
        items: textToItems(lines.slice(1).join("\n")),
      };
    }
  }
  return { name: "", items: textToItems(text) };
}
