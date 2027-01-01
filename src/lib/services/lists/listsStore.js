import { writable, derived, get } from "svelte/store";
import { browser } from "$app/environment";
import { listPreferences, loadListPreferences } from "./listPreferences.js";
import { getContributorSnapshot } from "$lib";
import { PRODUCT_LIMITS, STORAGE_KEYS } from "$lib/constants";
import { extractTags, normalizeTags } from "./itemTags.js";
import { ensureDurableStorage } from "../infrastructure/durableStorage.js";
import {
  mergeCollections,
  mergeTombstones,
  pruneStaleTombstones,
  reconcileSubItemCheckState,
  stampItemChanges,
} from "./listMergeService.js";
import {
  encryptSyncEnvelope,
  decryptSyncEnvelope,
} from "../realtime/syncCrypto.js";

export const LIST_COLOR_PRESETS = [
  {
    // Softened from #00d4ff (Pablo, 2026-09-23). Every other preset sits at
    // 0.45-0.77 saturation; that cyan was a flat 1.00 — the only fully
    // saturated COLD colour in a warm pastel app, and the first dot anyone
    // sees. It was not even ours: it traces to the "vibrant blue for accents"
    // primary in tailwind.config.js, the same leftover template theme that
    // was quietly supplying the app's grey default ink.
    //
    // Pink and Yellow below are deliberately left alone — they ARE
    // --zl-pass-color and --zl-cta-color, so the first three dots echo the
    // brand instead of merely coexisting with it.
    id: "list-blue",
    defaultName: "Blue List",
    color: "blue",
    primaryColor: "#62c9e8",
    accentColor: "#93dcf0",
    glowColor: "rgba(98, 201, 232, 0.28)",
  },
  {
    id: "list-pink",
    defaultName: "Pink List",
    color: "pink",
    primaryColor: "#ff6ac2",
    accentColor: "#ff82ca",
    glowColor: "rgba(255, 106, 194, 0.3)",
  },
  {
    id: "list-yellow",
    defaultName: "Yellow List",
    color: "yellow",
    primaryColor: "#ffb000",
    accentColor: "#ffd700",
    glowColor: "rgba(255, 176, 0, 0.3)",
  },
  {
    id: "list-sage",
    defaultName: "Sage List",
    color: "sage",
    primaryColor: "#52c785",
    accentColor: "#86efac",
    glowColor: "rgba(82, 199, 133, 0.28)",
  },
  {
    id: "list-lavender",
    defaultName: "Lavender List",
    color: "lavender",
    primaryColor: "#9b8cff",
    accentColor: "#c4b5fd",
    glowColor: "rgba(155, 140, 255, 0.28)",
  },
  {
    id: "list-coral",
    defaultName: "Coral List",
    color: "coral",
    primaryColor: "#ff8a7a",
    accentColor: "#ffb7ae",
    glowColor: "rgba(255, 138, 122, 0.28)",
  },
  {
    id: "list-mint",
    defaultName: "Mint List",
    color: "mint",
    primaryColor: "#4fd1c5",
    accentColor: "#80e8de",
    glowColor: "rgba(79, 209, 197, 0.28)",
  },
  {
    id: "list-orchid",
    defaultName: "Orchid List",
    color: "orchid",
    primaryColor: "#d946ef",
    accentColor: "#e879f9",
    glowColor: "rgba(217, 70, 239, 0.28)",
  },
  {
    id: "list-lime",
    defaultName: "Lime List",
    color: "lime",
    primaryColor: "#a3e635",
    accentColor: "#bef264",
    glowColor: "rgba(163, 230, 53, 0.28)",
  },
  {
    id: "list-indigo",
    defaultName: "Indigo List",
    color: "indigo",
    primaryColor: "#6366f1",
    accentColor: "#818cf8",
    glowColor: "rgba(99, 102, 241, 0.28)",
  },
  {
    id: "list-peach",
    defaultName: "Peach List",
    color: "peach",
    primaryColor: "#ff9f68",
    accentColor: "#ffc19e",
    glowColor: "rgba(255, 159, 104, 0.28)",
  },
  {
    id: "list-rose",
    defaultName: "Rose List",
    color: "rose",
    primaryColor: "#fb7185",
    accentColor: "#fda4af",
    glowColor: "rgba(251, 113, 133, 0.28)",
  },
];

// Default lists configuration: starts with 1 clean list and a + button.
// Free users can make 2 more lists without friction (3 total), unlocking 12 on upgrade.
const DEFAULT_LISTS = LIST_COLOR_PRESETS.slice(0, 1).map((palette) => ({
  id: palette.id,
  name: palette.defaultName,
  color: palette.color,
  primaryColor: palette.primaryColor,
  accentColor: palette.accentColor,
  glowColor: palette.glowColor,
  // The starter list IS the manual, and it teaches by being used: every line
  // is a real item you perform and then tick off. Two of these are here
  // because the gestures they name are otherwise invisible — a flick between
  // lists and a pull on the top of one leave no mark on the screen until you
  // already know to try them. Written in the same imperative register as the
  // original three on purpose; this is the one place in the app that is
  // allowed to give instructions, because it is a tutorial you can delete.
  items: [
    {
      id: "starter-swipe",
      text: "Tap + up top to add a list",
      checked: false,
      tags: [],
      order: 0,
      addedAt: Date.now() - 5000,
    },
    {
      id: "starter-flick",
      text: "Flick between lists — flick fast to spin",
      checked: false,
      tags: [],
      order: 1,
      addedAt: Date.now() - 4000,
    },
    {
      id: "starter-pull",
      text: "Pull this list down to add an item",
      checked: false,
      tags: [],
      order: 2,
      addedAt: Date.now() - 3000,
    },
    {
      id: "starter-dice",
      text: "Tap the dice to let fate pick",
      checked: false,
      tags: [],
      order: 3,
      addedAt: Date.now() - 2000,
    },
  ],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}));

// Only the untouched first list differs by device; stored lists never change
// when a browser resizes or a phone rotates.
function starterLists() {
  const phone = browser && window.matchMedia("(max-width: 639px)").matches;
  if (phone) return DEFAULT_LISTS;
  return DEFAULT_LISTS.map((list) => ({
    ...list,
    items: [
      { id: "starter-click", text: "Click + to add a list" },
      { id: "starter-type", text: "Press Enter to add another item" },
      { id: "starter-drag", text: "Drag a row to change its place" },
      { id: "starter-dice", text: "Tap the dice to let fate pick" },
    ].map((item, order) => ({
      ...item,
      checked: false,
      tags: [],
      order,
      addedAt: Date.now() - (5 - order) * 1000,
    })),
  }));
}

// Current schema version
const CURRENT_VERSION = 2;

function normalizeFreeformText(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ");
}

function clipTextByGraphemes(text, maxGraphemes) {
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

function countGraphemes(text) {
  if (!text) return 0;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return Array.from(seg.segment(text)).length;
  }
  return Array.from(text).length;
}

function normalizeItemText(text, options = {}) {
  const { stripConjunction = true } = options;
  const raw = normalizeFreeformText(text).replace(/\s+/g, " ").trim();
  if (raw === "---") return "---";
  let normalized = raw
    .replace(/^->\s+/, "→ ")
    .replace(/^(?:[-\u2022*+]\s+|\d+[.)]\s+|\[\s*\]\s*|\[\s*x\s*\]\s*)/i, "")
    .replace(/^["']|["']$/g, "");
  if (stripConjunction) {
    normalized = normalized.replace(/^(?:and|then|also)\s+/i, "");
  }
  normalized = normalized.replace(/[.!?]+$/g, "").trim();
  if (!normalized) return "";

  const clipped =
    countGraphemes(normalized) > PRODUCT_LIMITS.MAX_ITEM_TEXT_LENGTH
      ? `${clipTextByGraphemes(normalized, PRODUCT_LIMITS.MAX_ITEM_TEXT_LENGTH - 3).trim()}...`
      : normalized;

  return capitalizeFirstWord(clipped);
}

/**
 * Sentence-case the entry, but never fight a word that already knows its own
 * shape. Blindly upper-casing character zero turned "iPhone charger" into
 * "IPhone charger" and "eBay parcel" into "EBay parcel" — the app tidying
 * someone's list into something worse than they typed.
 *
 * The tell is an uppercase letter LATER in the first word: iPhone, eBay, pH,
 * iOS all carry one, and none of them want our help.
 */
function capitalizeFirstWord(text) {
  const first = text.charAt(0);
  if (!first || first === first.toUpperCase()) return text;

  const firstWord = text.split(/\s/)[0];
  if (/[A-Z]/.test(firstWord.slice(1))) return text;

  return first.toUpperCase() + text.slice(1);
}

export function getItemDedupeKey(text) {
  const norm = normalizeItemText(text).toLowerCase();
  if (norm === "---") return "---";
  const prefix = norm.startsWith("## ")
    ? "##:"
    : norm.startsWith("→ ")
      ? "->:"
      : "";
  const alnum = norm
    .replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/gu, " ")
    .trim();
  return prefix + (alnum || norm);
}

function getListPaletteForIndex(index = 0) {
  return LIST_COLOR_PRESETS[index % LIST_COLOR_PRESETS.length];
}

function findPresetIndexForList(list) {
  if (!list) return -1;
  const colorSlug = String(list.color || "")
    .trim()
    .toLowerCase();
  if (colorSlug) {
    const byColor = LIST_COLOR_PRESETS.findIndex(
      (palette) => palette.color === colorSlug,
    );
    if (byColor !== -1) return byColor;
  }
  const primaryHex = String(list.primaryColor || "")
    .trim()
    .toLowerCase();
  if (primaryHex) {
    const byHex = LIST_COLOR_PRESETS.findIndex(
      (palette) => palette.primaryColor.toLowerCase() === primaryHex,
    );
    if (byHex !== -1) return byHex;
  }
  if (list.id) {
    return LIST_COLOR_PRESETS.findIndex((palette) => palette.id === list.id);
  }
  return -1;
}

/**
 * Pick the next list colour in sequence without repeating any colour already
 * worn by an active list. Indexing by `state.lists.length` broke the moment a
 * middle list was deleted: `[Blue, Pink, Yellow]` minus `Pink` left length 2,
 * so the next `+` minted a second `Yellow` right beside the first. Advancing
 * from the rightmost list's preset index and skipping occupied colours keeps
 * the sequence moving forward around all 12 hues with zero twin tabs.
 */
export function pickNextListPalette(existingLists = []) {
  const total = LIST_COLOR_PRESETS.length;
  const lists = Array.isArray(existingLists) ? existingLists : [];
  const usedColors = new Set();
  let lastPaletteIndex = -1;

  for (const item of lists) {
    const idx = findPresetIndexForList(item);
    if (idx !== -1) {
      usedColors.add(LIST_COLOR_PRESETS[idx].color);
      lastPaletteIndex = idx;
    }
  }

  for (let step = 1; step <= total; step += 1) {
    const candidate = LIST_COLOR_PRESETS[(lastPaletteIndex + step) % total];
    if (!usedColors.has(candidate.color)) {
      return candidate;
    }
  }

  return LIST_COLOR_PRESETS[(lastPaletteIndex + 1) % total];
}

function getListPaletteForRecord(list, index = 0) {
  if (list?.id) {
    const matchingPreset = LIST_COLOR_PRESETS.find(
      (palette) => palette.id === list.id,
    );
    if (matchingPreset) return matchingPreset;
  }

  if (list?.color) {
    const matchingPalette = LIST_COLOR_PRESETS.find(
      (palette) => palette.color === list.color,
    );
    if (matchingPalette) return matchingPalette;
  }

  return getListPaletteForIndex(index);
}

/* Lists already on a device keep whatever colour they were saved with, so
   softening a preset would only ever reach NEW installs — everyone who already
   had ZipList would stare at the retired cyan forever. This repaints that one
   exact hex on load. Narrow on purpose: it matches the retired value only, and
   nothing in the app lets a person choose a list colour, so a list carrying
   #00d4ff was painted by the old preset and never by a human. */
const RETIRED_LIST_COLORS = {
  "#00d4ff": {
    primaryColor: "#62c9e8",
    accentColor: "#93dcf0",
    glowColor: "rgba(98, 201, 232, 0.28)",
  },
};

function repaintRetiredColor(list) {
  const replacement =
    RETIRED_LIST_COLORS[String(list?.primaryColor || "").toLowerCase()];
  return replacement ? { ...list, ...replacement } : list;
}

function normalizeSubItems(rawSubItems, options = {}) {
  if (!Array.isArray(rawSubItems) || rawSubItems.length === 0) {
    return undefined;
  }
  const now = Date.now();
  const seenIds = new Set();
  const clean = [];
  for (const sub of rawSubItems) {
    if (clean.length >= 25) break;
    const rawText = typeof sub === "string" ? sub : sub?.text;
    const text = normalizeItemText(rawText, options);
    if (!text) continue;
    let id =
      typeof sub === "object" && sub && typeof sub.id === "string" && sub.id
        ? sub.id
        : crypto.randomUUID();
    if (seenIds.has(id)) id = crypto.randomUUID();
    seenIds.add(id);
    clean.push({
      id,
      text,
      done: typeof sub === "object" && sub ? Boolean(sub.done) : false,
      updatedAt:
        typeof sub === "object" &&
        sub &&
        typeof sub.updatedAt === "number" &&
        Number.isFinite(sub.updatedAt)
          ? sub.updatedAt
          : now,
    });
  }
  return clean.length > 0 ? clean : undefined;
}

function normalizeListRecord(rawList, index = 0) {
  const list = repaintRetiredColor(rawList);
  const items = Array.isArray(list?.items) ? list.items : [];
  // Retire the old portal tutorial without deleting a real list: an untouched
  // starter has only starter-* ids, while personal entries get random ids.
  const migratedItems = isPristineStarterList({ ...list, items })
    ? items.filter((item) => item.id !== "starter-portal")
    : items;
  const normalizedItems = migratedItems.map((item) => {
    if (!item || typeof item !== "object") return item;
    const subItems = normalizeSubItems(item.subItems, {
      stripConjunction: false,
    });
    const prunedSubTombstones = pruneStaleTombstones(
      item.deletedSubItemIds || {},
    );
    let next = {
      ...item,
      tags: Array.isArray(item.tags) ? normalizeTags(item.tags) : [],
    };
    if (subItems) {
      next.subItems = subItems;
      next = reconcileSubItemCheckState(next);
    } else {
      delete next.subItems;
    }
    if (Object.keys(prunedSubTombstones).length > 0) {
      next.deletedSubItemIds = prunedSubTombstones;
    } else {
      delete next.deletedSubItemIds;
    }
    return next;
  });
  const timestamp = new Date().toISOString();
  const palette = getListPaletteForRecord(list, index);
  const name =
    typeof list?.name === "string" && list.name.trim()
      ? list.name.trim()
      : palette.defaultName;

  return {
    ...list,
    name,
    color: list?.color || palette.color,
    primaryColor: list?.primaryColor || palette.primaryColor,
    accentColor: list?.accentColor || palette.accentColor,
    glowColor: list?.glowColor || palette.glowColor,
    // Every list entering the store — from storage, an import, a live
    // snapshot — arrives already obeying the order invariant, so lists saved
    // by older builds heal on first load.
    items: withCompletedLast(normalizedItems),
    deletedItemIds: pruneStaleTombstones(list?.deletedItemIds || {}),
    createdAt: list?.createdAt || timestamp,
    updatedAt: list?.updatedAt || list?.createdAt || timestamp,
  };
}

// The untouched starter list is a per-device tutorial, not data. It never
// travels, and it steps aside when a real list with its id arrives — before
// this, pairing a fresh phone renamed the other device's first list back to
// "Blue List" and filled it with tutorial lines.
function isPristineStarterList(list) {
  const starter = DEFAULT_LISTS[0];
  return (
    list.id === starter.id &&
    list.name === starter.name &&
    list.items.every((item) => String(item.id).startsWith("starter-"))
  );
}

function getUniqueListName(baseName, existingLists = []) {
  const normalizedBaseName = String(baseName || "").trim() || "New List";
  const existingNames = new Set(
    existingLists.map((list) =>
      String(list.name || "")
        .trim()
        .toLowerCase(),
    ),
  );

  if (!existingNames.has(normalizedBaseName.toLowerCase())) {
    return normalizedBaseName;
  }

  let suffix = 2;
  while (existingNames.has(`${normalizedBaseName} ${suffix}`.toLowerCase())) {
    suffix += 1;
  }

  return `${normalizedBaseName} ${suffix}`;
}

/**
 * THE ORDER INVARIANT: ticked items live at the end of the array, and the
 * array IS the order.
 *
 * The list renders by splitting active from completed, but everything else —
 * text export, share links, saved files, live snapshots — walks `list.items`
 * raw. Those two disagreed the moment you ticked something and then added
 * more: the screen showed the done item last while the exported copy had it
 * stranded mid-list (Pablo: "the sort is kind of weird when it gets new
 * items", 2026-08-17). Normalising on write means what you see is what you
 * share, and rendering's split becomes a no-op that agrees.
 *
 * filter() preserves relative order, so unticking something leaves it where
 * it sits among the active items rather than teleporting.
 */
function withCompletedLast(items) {
  const active = [];
  const completed = [];
  for (const item of items) {
    (item.checked ? completed : active).push(item);
  }
  const merged = [...active, ...completed];
  return merged.map((item, index) =>
    item.order === index ? item : { ...item, order: index },
  );
}

function createLimitResult(message, reason = "limit") {
  return { ok: false, reason, message };
}

function createSuccessResult(extra = {}) {
  return { ok: true, ...extra };
}

function getLongListNudge(previousCount, nextCount) {
  return previousCount < PRODUCT_LIMITS.LONG_LIST_NUDGE_AT &&
    nextCount >= PRODUCT_LIMITS.LONG_LIST_NUDGE_AT
    ? `List has ${nextCount} items. Keep adding, or split into a fresh list.`
    : "";
}

export function getMaxListCount() {
  return getContributorSnapshot()
    ? PRODUCT_LIMITS.CONTRIBUTOR_MAX_LISTS
    : PRODUCT_LIMITS.FREE_MAX_LISTS;
}

function getMaxListsMessage(maxLists) {
  if (getContributorSnapshot()) {
    return `ZipList keeps ${maxLists} lists max. Rename one or clear space first.`;
  }

  return `Free tier keeps ${maxLists} lists. Unlock to expand to 12.`;
}

// Initialize the lists store
function createListsStore() {
  // Create the main store with default empty state
  const { subscribe, set, update } = writable({
    lists: [],
    activeListId: null,
    deletedListIds: {},
    version: CURRENT_VERSION,
  });

  let _initialized = false;
  let _recoveryMode = false;
  let _recoveryRaw = null;

  // Stored bytes exist but cannot be read as a lists array. Never overwrite
  // the only copy with starter defaults: keep the raw bytes (also copy to a
  // recovery key when there's room), show a usable starter view, and block
  // every persistence path until the data is exported or deliberately reset.
  function enterRecoveryMode(raw) {
    _recoveryMode = true;
    _recoveryRaw = raw;
    console.error(
      "[ListsStore] Stored lists data is unreadable — recovery mode on, nothing will be overwritten.",
    );
    try {
      localStorage.setItem(
        `${STORAGE_KEYS.LISTS_RECOVERY_PREFIX}${Date.now()}`,
        raw,
      );
    } catch {
      // Best-effort copy only; the original key stays untouched regardless.
    }
    const defaultLists = starterLists().map((list, index) =>
      normalizeListRecord(list, index),
    );
    set({
      lists: defaultLists,
      activeListId: defaultLists[0].id,
      deletedListIds: {},
      version: CURRENT_VERSION,
    });
  }

  // Initialize from localStorage or with defaults
  function initialize() {
    loadListPreferences();
    if (!browser || _initialized) return;
    _initialized = true;

    try {
      const rawSnapshotJSON = localStorage.getItem(STORAGE_KEYS.LISTS_SNAPSHOT);
      const rawListsJSON = localStorage.getItem(STORAGE_KEYS.LISTS);
      const rawDeletedJSON = localStorage.getItem(
        STORAGE_KEYS.DELETED_LIST_IDS,
      );
      let storedDeletedListIds = {};
      try {
        if (rawDeletedJSON) {
          storedDeletedListIds = pruneStaleTombstones(
            JSON.parse(rawDeletedJSON),
          );
        }
      } catch (err) {
        console.warn(
          "[ListsStore] Could not parse deleted list tombstones:",
          err,
        );
      }

      let storedLists = null;
      let snapshotActiveListId = null;
      let corruptRaw = null;
      let snapshotNeedsRewrite = false;

      if (rawSnapshotJSON !== null) {
        try {
          const snapshot = JSON.parse(rawSnapshotJSON);
          if (snapshot && Array.isArray(snapshot.lists)) {
            storedLists = snapshot.lists;
            storedDeletedListIds = pruneStaleTombstones(
              snapshot.deletedListIds || {},
            );
            snapshotActiveListId =
              typeof snapshot.activeListId === "string"
                ? snapshot.activeListId
                : null;
            _lastSnapshotRevision = Number(snapshot.revision) || 0;
          } else {
            corruptRaw = rawSnapshotJSON;
          }
        } catch {
          corruptRaw = rawSnapshotJSON;
        }
      } else if (rawListsJSON) {
        try {
          const parsed = JSON.parse(rawListsJSON);
          if (Array.isArray(parsed)) storedLists = parsed;
          else corruptRaw = rawListsJSON;
        } catch {
          corruptRaw = rawListsJSON;
        }
      }

      if (corruptRaw !== null && rawListsJSON) {
        // The snapshot key is unreadable — maybe the legacy key still holds
        // valid lists. Recover from it and rewrite the snapshot on next flush.
        try {
          const legacyParsed = JSON.parse(rawListsJSON);
          if (Array.isArray(legacyParsed)) {
            storedLists = legacyParsed;
            corruptRaw = null;
            snapshotNeedsRewrite = true;
          }
        } catch {
          // Both keys unreadable; stay in recovery mode.
        }
      }

      if (corruptRaw !== null) {
        enterRecoveryMode(corruptRaw);
        return;
      }

      // A `live_<roomId>` list is a VIEW of somebody else's list, minted when
      // you open their share link. It was never meant to outlive the visit, but
      // nothing removed it — so every link you opened deposited a permanent
      // extra list in your carousel.
      //
      // Cleaning up on disconnect isn't enough on its own: onDestroy doesn't
      // run when a tab is closed or the page is hard-navigated away from, which
      // is exactly how people leave a shared list. Sweeping on load catches
      // every exit. If you're actually still in the room, connectToLive mints
      // it again a moment later, so nothing is lost.
      if (Array.isArray(storedLists)) {
        storedLists = storedLists.filter(
          (l) => typeof l?.id !== "string" || !l.id.startsWith("live_"),
        );
      }

      const storedActiveListId =
        snapshotActiveListId ??
        localStorage.getItem(STORAGE_KEYS.ACTIVE_LIST_ID);

      // Initialize with stored data or defaults
      if (storedLists && storedLists.length > 0) {
        // Migration logic: If we have old lists with no ids, migrate to Blue List
        const isOldSchema = !storedLists.some((l) => typeof l?.id === "string");

        let finalLists;
        if (isOldSchema) {
          finalLists = starterLists().map((defaultList, index) =>
            normalizeListRecord(defaultList, index),
          );
          if (storedLists[0] && storedLists[0].items) {
            finalLists[0] = normalizeListRecord(
              {
                ...finalLists[0],
                items: storedLists[0].items,
                updatedAt: storedLists[0].updatedAt || new Date().toISOString(),
              },
              0,
            );
          }
        } else {
          // Preserve user stored lists cleanly
          finalLists = storedLists.map((list, index) =>
            normalizeListRecord(list, index),
          );
        }

        const resolvedActiveListId = finalLists.some(
          (list) => list.id === storedActiveListId,
        )
          ? storedActiveListId
          : finalLists[0].id;

        // Set the store with lists
        set({
          lists: finalLists,
          activeListId: resolvedActiveListId,
          deletedListIds: storedDeletedListIds,
          version: CURRENT_VERSION,
        });

        const finalListsJSON = JSON.stringify(finalLists);
        const needsPersistence =
          isOldSchema ||
          snapshotNeedsRewrite ||
          finalListsJSON !== JSON.stringify(storedLists) ||
          resolvedActiveListId !== storedActiveListId;

        if (needsPersistence) {
          persistToStorage();
        }
      } else {
        const defaultLists = starterLists().map((list, index) =>
          normalizeListRecord(list, index),
        );
        // Initialize with defaults
        set({
          lists: defaultLists,
          activeListId: defaultLists[0].id,
          deletedListIds: storedDeletedListIds,
          version: CURRENT_VERSION,
        });

        // Save to localStorage
        persistToStorage();
      }

      registerLifecycleFlush();
    } catch (error) {
      console.error("Error initializing lists from storage:", error);
      const fallbackLists = DEFAULT_LISTS.map((list, index) =>
        normalizeListRecord(list, index),
      );
      // Fallback to defaults on error
      set({
        lists: fallbackLists,
        activeListId: fallbackLists[0].id,
        deletedListIds: {},
        version: CURRENT_VERSION,
      });
    }
  }

  // Persist current state to localStorage (debounced)
  let _persistTimer = null;
  let _lifecycleFlushRegistered = false;
  let _persistDirty = false;
  let _lastSnapshotRevision = 0;

  function persistToStorage({ immediate = false } = {}) {
    if (!browser || _recoveryMode) return;
    _persistDirty = true;
    if (immediate) {
      _flushToStorage();
      return;
    }

    if (_persistTimer) clearTimeout(_persistTimer);
    _persistTimer = setTimeout(_flushToStorage, 300);
  }

  function persistCriticalChange() {
    persistToStorage({ immediate: true });
  }

  // Merge a snapshot another tab wrote into this tab's state (local-first
  // tombstones, live_* views preserved). Shared by flush and the storage event.
  function mergeRemoteCollection(state, remote) {
    const reconciled = mergeCollections({
      localLists: state.lists.filter((l) => !isPristineStarterList(l)),
      incomingLists: Array.isArray(remote.lists) ? remote.lists : [],
      localDeletedListIds: state.deletedListIds || {},
      incomingDeletedListIds: remote.deletedListIds || {},
      maxLists: getMaxListCount(),
    });
    const merged = new Map(
      reconciled.lists.map((l, index) => [l.id, normalizeListRecord(l, index)]),
    );
    const normalizedLists = [];
    for (const list of state.lists) {
      if (list.id.startsWith("live_")) {
        normalizedLists.push(list);
      } else if (merged.has(list.id)) {
        normalizedLists.push(merged.get(list.id));
        merged.delete(list.id);
      }
    }
    normalizedLists.push(...merged.values());

    let activeListId = state.activeListId;
    if (!normalizedLists.some((l) => l.id === activeListId)) {
      activeListId = normalizedLists[0]?.id || null;
    }

    const nextState = {
      ...state,
      lists: normalizedLists,
      deletedListIds: reconciled.deletedListIds,
      activeListId,
    };
    const changed =
      JSON.stringify(nextState.lists) !== JSON.stringify(state.lists) ||
      JSON.stringify(nextState.deletedListIds || {}) !==
        JSON.stringify(state.deletedListIds || {}) ||
      nextState.activeListId !== state.activeListId;
    return { nextState, changed };
  }

  function _flushToStorage() {
    if (_persistTimer) {
      clearTimeout(_persistTimer);
      _persistTimer = null;
    }
    if (!_persistDirty || _recoveryMode) return;

    try {
      let state = get({ subscribe });

      // Another tab may have written a newer snapshot since we last saw it.
      // Merge it before writing so a stale tab cannot clobber live edits.
      if (typeof localStorage !== "undefined") {
        const raw = localStorage.getItem(STORAGE_KEYS.LISTS_SNAPSHOT);
        if (raw) {
          try {
            const remote = JSON.parse(raw);
            const remoteRevision = Number(remote?.revision) || 0;
            if (
              remote &&
              Array.isArray(remote.lists) &&
              remoteRevision > _lastSnapshotRevision
            ) {
              _lastSnapshotRevision = remoteRevision;
              const { nextState, changed } = mergeRemoteCollection(
                state,
                remote,
              );
              if (changed) {
                state = nextState;
                set(nextState);
              }
            }
          } catch {
            // Malformed foreign snapshot: our own write below replaces it.
          }
        }
      }

      const nextRevision = _lastSnapshotRevision + 1;
      const prunedDeleted = pruneStaleTombstones(state.deletedListIds || {});
      const snapshot = {
        v: 1,
        revision: nextRevision,
        savedAt: Date.now(),
        activeListId: state.activeListId || "",
        lists: state.lists,
        deletedListIds: prunedDeleted,
      };

      // ONE key = the whole durable state, so a quota failure can't leave a
      // half-written collection (e.g. deletion without its tombstone).
      localStorage.setItem(
        STORAGE_KEYS.LISTS_SNAPSHOT,
        JSON.stringify(snapshot),
      );
      _lastSnapshotRevision = nextRevision;
      _persistDirty = false;

      // Legacy keys kept in sync for any older cached client. Best-effort —
      // the snapshot key is authoritative.
      try {
        localStorage.setItem(STORAGE_KEYS.LISTS, JSON.stringify(state.lists));
        localStorage.setItem(
          STORAGE_KEYS.ACTIVE_LIST_ID,
          state.activeListId || "",
        );
        localStorage.setItem(STORAGE_KEYS.LISTS_VERSION, String(state.version));
        localStorage.setItem(
          STORAGE_KEYS.DELETED_LIST_IDS,
          JSON.stringify(prunedDeleted),
        );
      } catch {
        // Snapshot already saved; a failed legacy mirror doesn't lose data.
      }

      // Every write lands here, so this is the one place that knows the user
      // has data worth keeping. Fire-and-forget, at most once per browser —
      // asking earlier would prompt about protecting data that doesn't exist.
      void ensureDurableStorage();
    } catch (error) {
      console.error("Error persisting lists to storage:", error);
      if (error.name === "QuotaExceededError" || error.code === 22) {
        if (browser && typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("ziplist-storage-error", {
              detail: {
                message:
                  "Storage is full! Please delete some items to keep saving.",
              },
            }),
          );
        }
      }
    }
  }

  function registerLifecycleFlush() {
    if (
      !browser ||
      _lifecycleFlushRegistered ||
      typeof window === "undefined" ||
      typeof document === "undefined"
    ) {
      return;
    }

    window.addEventListener("pagehide", _flushToStorage);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        _flushToStorage();
      }
    });
    // Another tab saved a snapshot: merge it into this tab's view so both
    // tabs converge instead of holding diverging in-memory collections.
    window.addEventListener("storage", (event) => {
      if (event.key !== STORAGE_KEYS.LISTS_SNAPSHOT || !event.newValue) return;
      let remote;
      try {
        remote = JSON.parse(event.newValue);
      } catch {
        return;
      }
      if (!remote || !Array.isArray(remote.lists)) return;
      const remoteRevision = Number(remote.revision) || 0;
      if (remoteRevision <= _lastSnapshotRevision) return;
      _lastSnapshotRevision = remoteRevision;
      const current = get({ subscribe });
      const { nextState, changed } = mergeRemoteCollection(current, remote);
      if (!changed) return;
      set(nextState);
      persistToStorage();
    });
    _lifecycleFlushRegistered = true;
  }

  function generateListId() {
    return crypto.randomUUID();
  }

  // Add a new list
  function addList(name = "") {
    const maxLists = getMaxListCount();
    let result = createLimitResult(getMaxListsMessage(maxLists), "max-lists");

    update((state) => {
      if (state.lists.length >= maxLists) {
        return state;
      }

      const palette = pickNextListPalette(state.lists);
      const resolvedName = getUniqueListName(
        name?.trim() ? name : palette.defaultName,
        state.lists,
      );
      const timestamp = new Date().toISOString();
      const newList = {
        id: generateListId(),
        name: resolvedName,
        color: palette.color,
        primaryColor: palette.primaryColor,
        accentColor: palette.accentColor,
        glowColor: palette.glowColor,
        items: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      const newState = {
        ...state,
        lists: [...state.lists, newList],
        activeListId: newList.id, // Auto-select the new list
      };

      result = createSuccessResult({ listId: newList.id });
      return newState;
    });

    if (result.ok) {
      persistCriticalChange();
    }

    return result;
  }

  // Save a shared list you're only VISITING as one of your own. The
  // `live_<roomId>` placeholder is a view of somebody else's list that would
  // otherwise vanish the moment you leave the room — this copies it into a
  // permanent list with a real id and drops the placeholder.
  function keepSharedList(listId) {
    let result = createLimitResult("That shared list has gone.", "not-found");

    update((state) => {
      const source = state.lists.find((list) => list.id === listId);
      if (!source) return state;

      const maxLists = getMaxListCount();
      // The placeholder counts toward the cap, but it's the thing being
      // replaced — exclude it from the room we're checking.
      const permanentCount = state.lists.filter(
        (list) => list.id !== listId,
      ).length;
      if (permanentCount >= maxLists) {
        result = createLimitResult(getMaxListsMessage(maxLists), "max-lists");
        return state;
      }

      const otherLists = state.lists.filter((list) => list.id !== listId);
      const sourceIndex = findPresetIndexForList(source);
      const colorTaken =
        sourceIndex === -1 ||
        otherLists.some((list) => findPresetIndexForList(list) === sourceIndex);
      const assignedPalette = colorTaken
        ? pickNextListPalette(otherLists)
        : null;

      const timestamp = new Date().toISOString();
      const newList = {
        ...source,
        ...(assignedPalette
          ? {
              color: assignedPalette.color,
              primaryColor: assignedPalette.primaryColor,
              accentColor: assignedPalette.accentColor,
              glowColor: assignedPalette.glowColor,
            }
          : {}),
        id: generateListId(),
        items: Array.isArray(source.items) ? source.items : [],
        isLive: false,
        liveRoomId: null,
        liveSyncPhrase: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      result = createSuccessResult({ listId: newList.id });
      return {
        ...state,
        lists: [...state.lists.filter((list) => list.id !== listId), newList],
        activeListId: newList.id,
      };
    });

    if (result.ok) persistCriticalChange();
    return result;
  }

  // Delete a list by ID
  function deleteList(listId) {
    update((state) => {
      const listIndex = state.lists.findIndex((list) => list.id === listId);
      if (listIndex === -1) return state;

      // Create a new array without the deleted list
      const newLists = [...state.lists];
      newLists.splice(listIndex, 1);

      // Ensure we have at least one list
      let activeListId = state.activeListId;
      let recreatedDefaultId = null;
      if (newLists.length === 0) {
        const defaultList = normalizeListRecord(
          { ...DEFAULT_LISTS[0], items: [] },
          0,
        );
        newLists.push(defaultList);
        activeListId = defaultList.id;
        recreatedDefaultId = defaultList.id;
      } else if (state.activeListId === listId) {
        // If we deleted the active list, select the first list
        activeListId = newLists[0].id;
      }

      const nextDeleted = {
        ...(state.deletedListIds || {}),
        [listId]: Date.now(),
      };
      // Recreating the default list must not leave its own tombstone alive to
      // delete a peer's fresh copy on the next sync.
      if (recreatedDefaultId) delete nextDeleted[recreatedDefaultId];

      return {
        ...state,
        lists: newLists,
        deletedListIds: pruneStaleTombstones(nextDeleted),
        activeListId,
      };
    });

    persistCriticalChange();
  }

  // Set the active list
  function setActiveList(listId) {
    let changed = false;
    update((state) => {
      if (state.activeListId === listId) return state;
      // Make sure the ID exists in our lists
      const listExists = state.lists.some((list) => list.id === listId);
      if (!listExists) return state;

      changed = true;
      return {
        ...state,
        activeListId: listId,
      };
    });

    if (changed) {
      persistToStorage();
    }
  }

  // Get all unique tags across all lists
  function getAllTags() {
    const state = get({ subscribe });
    return [
      ...new Set(
        (state.lists ?? []).flatMap((list) =>
          (list.items ?? []).flatMap((item) => item.tags ?? []),
        ),
      ),
    ];
  }

  function reopenCheckedItem(
    existing,
    { nowTime, tags = [], subItems = undefined } = {},
  ) {
    const mergedTags = normalizeTags([...(existing.tags || []), ...tags]);
    const nextSubItems =
      subItems !== undefined
        ? subItems
        : Array.isArray(existing.subItems) && existing.subItems.length > 0
          ? existing.subItems.map((sub) => ({
              ...sub,
              done: false,
              updatedAt: nowTime,
            }))
          : undefined;
    const reopened = {
      ...existing,
      checked: false,
      completedAt: undefined,
      checkedAt: nowTime,
      updatedAt: nowTime,
      tags: mergedTags,
    };
    if (nextSubItems) {
      reopened.subItems = nextSubItems;
    } else {
      delete reopened.subItems;
    }
    return reopened;
  }

  function insertItemsIntoList(
    items,
    incoming,
    { afterItemId = null, position = "top" } = {},
  ) {
    if (afterItemId !== null) {
      const anchorIdx = items.findIndex(
        (item) => !item.checked && item.id === afterItemId,
      );
      if (anchorIdx !== -1) {
        return [
          ...items.slice(0, anchorIdx + 1),
          ...incoming,
          ...items.slice(anchorIdx + 1),
        ];
      }
    }

    return position === "bottom"
      ? [...items, ...incoming]
      : [...incoming, ...items];
  }

  // Add an item to a specific list (or active list by default)
  function addItem(text, listId = null, options = {}) {
    // Tags come off the RAW text: normalizeItemText strips trailing punctuation
    // and would happily mangle a hashtag on the way past.
    const vocab = getAllTags();
    const { text: bodyText, tags } = extractTags(text, vocab);
    const normalizedText = normalizeItemText(bodyText);
    if (!normalizedText) {
      return createLimitResult("Add a few words first.", "empty");
    }

    let result = createLimitResult("That item is already here.", "duplicate");

    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            const dedupeKey = getItemDedupeKey(normalizedText);
            const activeDuplicate =
              normalizedText !== "---" &&
              list.items.some(
                (item) =>
                  !item.checked && getItemDedupeKey(item.text) === dedupeKey,
              );
            if (activeDuplicate) {
              return list;
            }

            const nowTime = Date.now();
            const normalizedSubs = normalizeSubItems(options?.subItems);
            const insertPosition =
              options?.position === "top" || options?.position === "bottom"
                ? options.position
                : get(listPreferences).newItems;
            const afterItemId = options?.afterItemId ?? null;

            const checkedMatch =
              normalizedText !== "---"
                ? list.items.find(
                    (item) =>
                      item.checked && getItemDedupeKey(item.text) === dedupeKey,
                  )
                : null;

            if (checkedMatch) {
              const reopened = reopenCheckedItem(checkedMatch, {
                nowTime,
                tags,
                subItems: normalizedSubs,
              });
              const remaining = list.items.filter(
                (item) => item.id !== checkedMatch.id,
              );
              const nextItems = insertItemsIntoList(remaining, [reopened], {
                afterItemId,
                position: insertPosition,
              });
              result = createSuccessResult({
                itemId: reopened.id,
                addedCount: 0,
                reopenedCount: 1,
                message: "Back on the list.",
              });
              return {
                ...list,
                items: withCompletedLast(nextItems),
                updatedAt: new Date(nowTime).toISOString(),
              };
            }

            const newItem = {
              id: crypto.randomUUID(),
              text: normalizedText,
              checked: false,
              tags,
              ...(normalizedSubs ? { subItems: normalizedSubs } : {}),
              addedAt: nowTime, // entry-date sort key
              updatedAt: nowTime,
            };
            const nextCount = list.items.length + 1;
            result = createSuccessResult({
              itemId: newItem.id,
              addedCount: 1,
              reopenedCount: 0,
              message: getLongListNudge(list.items.length, nextCount),
            });

            const nextItems = insertItemsIntoList(list.items, [newItem], {
              afterItemId,
              position: insertPosition,
            });

            return {
              ...list,
              items: withCompletedLast(nextItems),
              updatedAt: new Date(nowTime).toISOString(),
            };
          }
          return list;
        }),
      };
    });

    if (result.ok) {
      persistToStorage();
    }

    return result;
  }

  // Add multiple items to a list (or active list)
  function addItems(items, listId = null, options = {}) {
    if (!items || !items.length) {
      return createSuccessResult({
        addedCount: 0,
        reopenedCount: 0,
        skippedCount: 0,
        truncatedItemCount: 0,
        truncatedSubCount: 0,
        addedIds: [],
        addedTags: [],
      });
    }

    const fromPaste = Boolean(options?.fromPaste);
    const afterItemId = options?.afterItemId ?? null;
    const maxBatch =
      typeof options?.maxItems === "number" && options.maxItems > 0
        ? options.maxItems
        : fromPaste
          ? PRODUCT_LIMITS.MAX_IMPORT_ITEMS
          : items.length;
    const cappedInput = items.slice(0, maxBatch);
    const truncatedItemCount = Math.max(0, items.length - cappedInput.length);
    const normOpts = { stripConjunction: !fromPaste };

    let result = createSuccessResult({
      addedCount: 0,
      reopenedCount: 0,
      skippedCount: 0,
      truncatedItemCount,
      truncatedSubCount: 0,
      addedIds: [],
      addedTags: [],
    });

    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            const activeKeys = new Set();
            const checkedByKey = new Map();
            for (const item of list.items) {
              const key = getItemDedupeKey(item.text);
              if (item.checked) {
                if (!checkedByKey.has(key)) checkedByKey.set(key, item);
              } else {
                activeKeys.add(key);
              }
            }
            // Accepts plain strings (speech path) or {text, checked} objects
            // (pasted text, which can carry ticked items). Hardcoding
            // checked:false meant a copy-then-paste round trip silently lost
            // everything the user had already ticked off.
            const vocab = getAllTags();
            let truncatedSubCount = 0;
            const parsedEntries = cappedInput
              .map((entry) => {
                const raw = typeof entry === "string" ? entry : entry?.text;
                const { text: bodyText, tags } = extractTags(raw, vocab);
                const rawSubArr =
                  typeof entry === "object" &&
                  entry &&
                  Array.isArray(entry.subItems)
                    ? entry.subItems
                    : null;
                if (rawSubArr && rawSubArr.length > 25) {
                  truncatedSubCount += rawSubArr.length - 25;
                }
                const subItems = rawSubArr
                  ? normalizeSubItems(rawSubArr, normOpts)
                  : undefined;
                return {
                  text: normalizeItemText(bodyText, normOpts),
                  checked:
                    typeof entry === "string" ? false : Boolean(entry?.checked),
                  tags: tags.length ? tags : normalizeTags(entry?.tags, vocab),
                  subItems,
                };
              })
              .filter((entry) => entry.text.length > 0);

            const stamp = Date.now();
            const landedItems = [];
            const addedIds = [];
            const reopenedIds = new Set();
            const landedTags = new Set();
            let addedCount = 0;
            let reopenedCount = 0;
            let skippedCount = 0;

            parsedEntries.forEach((entry, index) => {
              const nowTime = stamp + index;
              if (entry.text === "---") {
                const newDivider = {
                  id: crypto.randomUUID(),
                  text: entry.text,
                  checked: entry.checked,
                  tags: entry.tags ?? [],
                  order: list.items.length + landedItems.length,
                  addedAt: nowTime,
                  updatedAt: nowTime,
                };
                landedItems.push(newDivider);
                addedIds.push(newDivider.id);
                addedCount += 1;
                return;
              }

              const key = getItemDedupeKey(entry.text);
              if (activeKeys.has(key)) {
                skippedCount += 1;
                return;
              }

              const checkedMatch = checkedByKey.get(key);
              if (checkedMatch) {
                if (entry.checked) {
                  skippedCount += 1;
                  return;
                }
                checkedByKey.delete(key);
                activeKeys.add(key);
                const reopened = reopenCheckedItem(checkedMatch, {
                  nowTime,
                  tags: entry.tags ?? [],
                  subItems: entry.subItems,
                });
                landedItems.push(reopened);
                reopenedIds.add(reopened.id);
                reopenedCount += 1;
                for (const tag of reopened.tags || []) landedTags.add(tag);
                return;
              }

              activeKeys.add(key);
              const base = {
                id: crypto.randomUUID(),
                text: entry.text,
                checked: entry.checked,
                tags: entry.tags ?? [],
                ...(entry.subItems ? { subItems: entry.subItems } : {}),
                order: list.items.length + landedItems.length,
                addedAt: nowTime, // entry-date sort key (index keeps batch order)
                updatedAt: nowTime,
              };
              const created = entry.subItems
                ? reconcileSubItemCheckState(base)
                : base;
              landedItems.push(created);
              addedIds.push(created.id);
              addedCount += 1;
              for (const tag of created.tags || []) landedTags.add(tag);
            });

            if (landedItems.length === 0) {
              result = {
                ...createLimitResult(
                  "Those items are already here.",
                  "duplicate",
                ),
                addedCount: 0,
                reopenedCount: 0,
                skippedCount,
                truncatedItemCount,
                truncatedSubCount,
                addedIds: [],
                addedTags: [],
              };
              return list;
            }

            const remainingItems =
              reopenedIds.size > 0
                ? list.items.filter((item) => !reopenedIds.has(item.id))
                : list.items;
            const nextCount = remainingItems.length + landedItems.length;
            const longListMessage = getLongListNudge(
              list.items.length,
              nextCount,
            );
            result = createSuccessResult({
              addedCount,
              reopenedCount,
              skippedCount,
              truncatedItemCount,
              truncatedSubCount,
              addedIds,
              addedTags: [...landedTags],
              message:
                longListMessage ||
                (skippedCount > 0 && addedCount + reopenedCount > 0
                  ? `Added ${addedCount + reopenedCount}. Skipped ${skippedCount} duplicate ${skippedCount === 1 ? "item" : "items"}.`
                  : ""),
            });

            const insertPosition =
              options?.position === "top" || options?.position === "bottom"
                ? options.position
                : get(listPreferences).newItems;
            const combined = insertItemsIntoList(remainingItems, landedItems, {
              afterItemId,
              position: insertPosition,
            });

            return {
              ...list,
              items: withCompletedLast(combined),
              updatedAt: new Date(stamp + landedItems.length).toISOString(),
            };
          }
          return list;
        }),
      };
    });

    if (result.ok && (result.addedCount > 0 || result.reopenedCount > 0)) {
      // One write per completed take, not per keystroke.
      persistCriticalChange();
    }

    return result;
  }

  // Toggle an item's checked state
  function toggleItem(itemId, listId = null) {
    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            return {
              ...list,
              // Ticking sinks the item to the bottom in the DATA, not just on
              // screen — see withCompletedLast.
              items: withCompletedLast(
                list.items.map((item) => {
                  if (item.id === itemId) {
                    const nowMs = Date.now();
                    const nowIso = new Date(nowMs).toISOString();
                    const nextChecked = !item.checked;
                    const nextSubItems =
                      Array.isArray(item.subItems) && item.subItems.length > 0
                        ? item.subItems.map((sub) => ({
                            ...sub,
                            done: nextChecked,
                            updatedAt: nowMs,
                          }))
                        : item.subItems;
                    return {
                      ...item,
                      checked: nextChecked,
                      ...(nextSubItems ? { subItems: nextSubItems } : {}),
                      // Add completedAt timestamp when checked, remove it when unchecked
                      completedAt: nextChecked ? nowIso : undefined,
                      // Stamped on BOTH directions: an uncheck clears
                      // completedAt, so without this a synced uncheck has no
                      // time and the other device's stale tick always wins.
                      checkedAt: nowMs,
                      updatedAt: nowMs,
                    };
                  }
                  return item;
                }),
              ),
              updatedAt: new Date().toISOString(),
            };
          }
          return list;
        }),
      };
    });

    persistToStorage();
  }

  // ── 1-Level Sub-Items ("Unzipped" Cards) ────────────────────────────────
  function addSubItem(itemId, text, listId = null) {
    const normalizedText = normalizeItemText(text);
    if (!normalizedText) {
      return createLimitResult("Add a few words first.", "empty");
    }

    let result = createLimitResult("Could not add step.", "not-found");

    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id !== targetListId) return list;
          let changed = false;
          const nowMs = Date.now();
          const nextItems = list.items.map((item) => {
            if (item.id !== itemId) return item;
            const existingSubs = Array.isArray(item.subItems)
              ? item.subItems
              : [];
            if (existingSubs.length >= 25) {
              result = createLimitResult(
                "Up to 25 steps per card.",
                "max-sub-items",
              );
              return item;
            }
            const newSub = {
              id: crypto.randomUUID(),
              text: normalizedText,
              done: false,
              updatedAt: nowMs,
            };
            changed = true;
            result = createSuccessResult({ subItemId: newSub.id });
            return {
              ...item,
              // Adding an open step to a completed card reopens the parent.
              checked: false,
              completedAt: undefined,
              checkedAt: item.checked ? nowMs : item.checkedAt,
              subItems: [...existingSubs, newSub],
              updatedAt: nowMs,
            };
          });
          if (!changed) return list;
          return {
            ...list,
            items: withCompletedLast(nextItems),
            updatedAt: new Date(nowMs).toISOString(),
          };
        }),
      };
    });

    if (result.ok) persistToStorage();
    return result;
  }

  function toggleSubItem(itemId, subItemId, listId = null) {
    let outcome = {
      ok: false,
      done: false,
      parentAutoCompleted: false,
      parentReopened: false,
    };

    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id !== targetListId) return list;
          let changed = false;
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();

          const nextItems = list.items.map((item) => {
            if (item.id !== itemId || !Array.isArray(item.subItems))
              return item;
            let foundSub = false;
            const nextSubs = item.subItems.map((sub) => {
              if (sub.id !== subItemId) return sub;
              foundSub = true;
              const nextDone = !sub.done;
              outcome.done = nextDone;
              return { ...sub, done: nextDone, updatedAt: nowMs };
            });
            if (!foundSub) return item;

            changed = true;
            outcome.ok = true;

            const allDone =
              nextSubs.length > 0 && nextSubs.every((sub) => sub.done);
            const wasChecked = Boolean(item.checked);

            if (allDone && !wasChecked) {
              outcome.parentAutoCompleted = true;
              return {
                ...item,
                subItems: nextSubs,
                checked: true,
                completedAt: nowIso,
                checkedAt: nowMs,
                updatedAt: nowMs,
              };
            }
            if (!allDone && wasChecked) {
              outcome.parentReopened = true;
              return {
                ...item,
                subItems: nextSubs,
                checked: false,
                completedAt: undefined,
                checkedAt: nowMs,
                updatedAt: nowMs,
              };
            }

            return {
              ...item,
              subItems: nextSubs,
              updatedAt: nowMs,
            };
          });

          if (!changed) return list;
          return {
            ...list,
            items: withCompletedLast(nextItems),
            updatedAt: nowIso,
          };
        }),
      };
    });

    if (outcome.ok) persistToStorage();
    return outcome;
  }

  function removeSubItem(itemId, subItemId, listId = null) {
    let removed = false;
    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id !== targetListId) return list;
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          let changed = false;
          const nextItems = list.items.map((item) => {
            if (item.id !== itemId || !Array.isArray(item.subItems))
              return item;
            const nextSubs = item.subItems.filter(
              (sub) => sub.id !== subItemId,
            );
            if (nextSubs.length === item.subItems.length) return item;
            changed = true;
            removed = true;
            const next = {
              ...item,
              deletedSubItemIds: pruneStaleTombstones(
                {
                  ...(item.deletedSubItemIds || {}),
                  [subItemId]: nowMs,
                },
                nowMs,
              ),
              updatedAt: nowMs,
            };
            if (nextSubs.length > 0) {
              next.subItems = nextSubs;
              if (!item.checked && nextSubs.every((s) => s.done)) {
                next.checked = true;
                next.completedAt = nowIso;
                next.checkedAt = nowMs;
              }
            } else {
              delete next.subItems;
            }
            return next;
          });
          if (!changed) return list;
          return {
            ...list,
            items: withCompletedLast(nextItems),
            updatedAt: nowIso,
          };
        }),
      };
    });
    if (removed) persistToStorage();
    return removed;
  }

  function promoteSubItem(itemId, subItemId, listId = null) {
    let promotedId = null;
    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id !== targetListId) return list;
          const parentIndex = list.items.findIndex((i) => i.id === itemId);
          if (parentIndex === -1) return list;
          const parent = list.items[parentIndex];
          if (!Array.isArray(parent.subItems)) return list;
          const targetSub = parent.subItems.find((s) => s.id === subItemId);
          if (!targetSub) return list;

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const remainingSubs = parent.subItems.filter(
            (s) => s.id !== subItemId,
          );
          const updatedParent = {
            ...parent,
            deletedSubItemIds: pruneStaleTombstones(
              {
                ...(parent.deletedSubItemIds || {}),
                [subItemId]: nowMs,
              },
              nowMs,
            ),
            updatedAt: nowMs,
          };
          if (remainingSubs.length > 0) {
            updatedParent.subItems = remainingSubs;
            if (!parent.checked && remainingSubs.every((s) => s.done)) {
              updatedParent.checked = true;
              updatedParent.completedAt = nowIso;
              updatedParent.checkedAt = nowMs;
            }
          } else {
            delete updatedParent.subItems;
          }

          const promotedItem = {
            id: crypto.randomUUID(),
            text: targetSub.text,
            checked: Boolean(targetSub.done),
            ...(targetSub.done
              ? { completedAt: nowIso, checkedAt: nowMs }
              : {}),
            tags: [],
            addedAt: nowMs,
            updatedAt: nowMs,
          };
          promotedId = promotedItem.id;

          const nextItems = [
            ...list.items.slice(0, parentIndex),
            updatedParent,
            promotedItem,
            ...list.items.slice(parentIndex + 1),
          ];

          return {
            ...list,
            items: withCompletedLast(nextItems),
            updatedAt: nowIso,
          };
        }),
      };
    });
    if (promotedId) persistCriticalChange();
    return promotedId;
  }

  // Edit an item's text
  function editItem(itemId, newText, listId = null) {
    const vocab = getAllTags();
    const { text: bodyText, tags } = extractTags(newText, vocab);
    const normalizedText = normalizeItemText(bodyText);
    if (!normalizedText) return;

    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            return {
              ...list,
              items: list.items.map((item) =>
                item.id === itemId
                  ? {
                      ...item,
                      text: normalizedText,
                      // Typing a #tag while editing adds it; removing the
                      // hashtag from the text removes the tag. The text IS the
                      // source of truth, so there's no second thing to keep in
                      // sync and no way for the two to disagree.
                      tags,
                      updatedAt: Date.now(),
                    }
                  : item,
              ),
              updatedAt: new Date().toISOString(),
            };
          }
          return list;
        }),
      };
    });

    persistToStorage();
  }

  // Remove an item from a list
  function removeItem(itemId, listId = null) {
    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            const nextDeleted = {
              ...(list.deletedItemIds || {}),
              [itemId]: Date.now(),
            };
            return {
              ...list,
              items: list.items.filter((item) => item.id !== itemId),
              deletedItemIds: pruneStaleTombstones(nextDeleted),
              updatedAt: new Date().toISOString(),
            };
          }
          return list;
        }),
      };
    });

    persistToStorage();
  }

  // Move an item between lists while preserving the original item record.
  function moveItem(itemId, fromListId, toListId) {
    if (!itemId || !fromListId || !toListId || fromListId === toListId) {
      return createLimitResult("Choose a different list first.", "same-list");
    }

    let result = createLimitResult("Could not move that item.", "not-found");

    update((state) => {
      const sourceList = state.lists.find((list) => list.id === fromListId);
      const targetList = state.lists.find((list) => list.id === toListId);
      const itemToMove = sourceList?.items.find((item) => item.id === itemId);

      if (!sourceList || !targetList || !itemToMove) {
        return state;
      }

      const duplicateExists = targetList.items.some(
        (item) =>
          getItemDedupeKey(item.text) === getItemDedupeKey(itemToMove.text),
      );

      if (duplicateExists) {
        result = createLimitResult(
          `${itemToMove.text} is already in ${targetList.name}.`,
          "duplicate",
        );
        return state;
      }

      const timestamp = new Date().toISOString();
      const targetInsertIndex = itemToMove.checked
        ? targetList.items.length
        : targetList.items.findIndex((item) => item.checked);
      const resolvedInsertIndex =
        targetInsertIndex === -1 ? targetList.items.length : targetInsertIndex;

      const nextLists = state.lists.map((list) => {
        if (list.id === fromListId) {
          const nextDeleted = {
            ...(list.deletedItemIds || {}),
            [itemId]: Date.now(),
          };
          return {
            ...list,
            items: list.items
              .filter((item) => item.id !== itemId)
              .map((item, index) => ({ ...item, order: index })),
            deletedItemIds: pruneStaleTombstones(nextDeleted),
            updatedAt: timestamp,
          };
        }

        if (list.id === toListId) {
          const nextItems = [...list.items];
          const movedItem = { ...itemToMove, updatedAt: Date.now() };
          nextItems.splice(resolvedInsertIndex, 0, movedItem);

          const nextDeleted = { ...(list.deletedItemIds || {}) };
          delete nextDeleted[itemId];

          return {
            ...list,
            items: nextItems.map((item, index) => ({ ...item, order: index })),
            deletedItemIds: nextDeleted,
            updatedAt: timestamp,
          };
        }

        return list;
      });

      result = createSuccessResult({
        itemId,
        fromListId,
        toListId,
        message: `Moved to ${targetList.name}.`,
      });

      return {
        ...state,
        lists: nextLists,
      };
    });

    if (result.ok) {
      persistCriticalChange();
    }

    return result;
  }

  // Clear all items from a list
  function clearList(listId = null) {
    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            const now = Date.now();
            const clearedTombstones = {};
            for (const item of list.items) {
              clearedTombstones[item.id] = now;
            }
            const nextDeleted = {
              ...(list.deletedItemIds || {}),
              ...clearedTombstones,
            };
            return {
              ...list,
              items: [],
              deletedItemIds: pruneStaleTombstones(nextDeleted),
              updatedAt: new Date(now).toISOString(),
            };
          }
          return list;
        }),
      };
    });

    persistToStorage();
  }

  // Rename a list
  function renameList(newName, listId = null) {
    const nextName = String(newName || "")
      .trim()
      .slice(0, PRODUCT_LIMITS.MAX_LIST_NAME_LENGTH);
    if (!nextName) return;

    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            return {
              ...list,
              name: nextName,
              updatedAt: new Date().toISOString(),
            };
          }
          return list;
        }),
      };
    });

    persistToStorage();
  }

  // Insert or replace a list record while preserving the target ID
  function upsertList(listData, listId = null) {
    if (!listData) return;

    update((state) => {
      const targetListId = listId || listData.id || state.activeListId;
      if (!targetListId) return state;

      const existingIndex = state.lists.findIndex(
        (list) => list.id === targetListId,
      );
      const existing = existingIndex === -1 ? null : state.lists[existingIndex];
      // Partial updates ({ id, isLive: false }) layer over the stored list.
      // Normalized bare, they rebuilt it from nothing — no items, default
      // name — which is how ending a live share used to empty the list.
      const merged = { ...existing, ...listData, id: targetListId };
      const items = Array.isArray(merged.items) ? merged.items : [];
      const stamped = existing
        ? stampItemChanges(existing, items)
        : { items, deletedItemIds: merged.deletedItemIds };
      const combinedDeletedItemIds = mergeTombstones(
        merged.deletedItemIds,
        stamped.deletedItemIds,
      );

      let { deletedListIds } = state;
      let updatedAt = listData.updatedAt || new Date().toISOString();
      if (deletedListIds?.[targetListId]) {
        // An undone list delete has to outrank its own tombstone, or the
        // next sync deletes it again.
        deletedListIds = { ...deletedListIds };
        delete deletedListIds[targetListId];
        updatedAt = new Date().toISOString();
      }

      const seedPalette =
        existingIndex === -1 && !merged.color && !merged.primaryColor
          ? pickNextListPalette(state.lists)
          : null;
      const normalizedList = normalizeListRecord(
        {
          ...merged,
          ...(seedPalette
            ? {
                color: seedPalette.color,
                primaryColor: seedPalette.primaryColor,
                accentColor: seedPalette.accentColor,
                glowColor: seedPalette.glowColor,
              }
            : {}),
          ...stamped,
          deletedItemIds: combinedDeletedItemIds,
          updatedAt,
        },
        existingIndex === -1 ? state.lists.length : existingIndex,
      );

      return {
        ...state,
        deletedListIds,
        lists:
          existingIndex === -1
            ? [...state.lists, normalizedList]
            : state.lists.map((list) =>
                list.id === targetListId ? normalizedList : list,
              ),
      };
    });

    persistToStorage();
  }

  // Reorder items in a list
  function reorderItems(reorderedItems, listId = null) {
    const orderedIds = [
      ...new Set(
        reorderedItems
          .map((item) => (typeof item === "object" ? item?.id : item))
          .filter(Boolean),
      ),
    ];
    const orderedIdSet = new Set(orderedIds);

    update((state) => {
      const targetListId = listId || state.activeListId;
      return {
        ...state,
        lists: state.lists.map((list) => {
          if (list.id === targetListId) {
            const itemsById = new Map(
              list.items.map((item) => [item.id, item]),
            );
            const orderedItems = orderedIds
              .map((id) => itemsById.get(id))
              .filter(Boolean);
            const unseenItems = list.items.filter(
              (item) => !orderedIdSet.has(item.id),
            );

            const updatedItems = withCompletedLast([
              ...orderedItems,
              ...unseenItems,
            ]);

            return {
              ...list,
              items: updatedItems,
              updatedAt: new Date().toISOString(),
            };
          }
          return list;
        }),
      };
    });

    persistToStorage();
  }

  // Export the full collection bundle, optionally encrypted into an AES-GCM envelope
  async function exportCollectionBundle(
    keyOrPassphrase = null,
    optionalSalt = null,
  ) {
    const state = get({ subscribe });
    const ownedLists = state.lists
      .filter((l) => !l.id.startsWith("live_") && !isPristineStarterList(l))
      .map((l) => ({
        ...l,
        deletedItemIds: pruneStaleTombstones(l.deletedItemIds || {}),
      }));

    const bundle = {
      version: 1,
      schema: "ziplist_collection_bundle",
      exportedAt: Date.now(),
      lists: ownedLists,
      deletedListIds: pruneStaleTombstones(state.deletedListIds || {}),
    };

    if (!keyOrPassphrase) {
      return bundle;
    }

    const envelope = await encryptSyncEnvelope(
      bundle,
      keyOrPassphrase,
      optionalSalt,
    );
    return {
      type: "sync_envelope",
      version: 1,
      iv: envelope.iv,
      ct: envelope.ct,
      salt: envelope.salt,
      updatedAt: Date.now(),
    };
  }

  // Import a collection bundle (raw object or encrypted sync envelope) and two-way merge
  async function importCollectionBundle(
    payload,
    keyOrPassphrase = null,
    optionalSalt = null,
    withApply = (apply) => apply(),
  ) {
    if (!payload) return { ok: false, error: "Empty payload" };

    let bundle = payload;
    if (payload.ct && payload.iv) {
      if (!keyOrPassphrase) {
        return {
          ok: false,
          error: "Missing decryption key for encrypted bundle",
        };
      }
      try {
        bundle = await decryptSyncEnvelope(
          payload,
          keyOrPassphrase,
          optionalSalt,
        );
      } catch (err) {
        console.error("[ListsStore] Failed to decrypt collection bundle:", err);
        return { ok: false, error: "Decryption failed" };
      }
    }

    if (!bundle || !Array.isArray(bundle.lists)) {
      return { ok: false, error: "Invalid bundle structure" };
    }

    let mergeResult = null;
    withApply(() =>
      update((state) => {
        const hasIncomingLists = bundle.lists.length > 0;
        const hadOnlyStarter =
          state.lists.length === 0 ||
          state.lists.every((l) => isPristineStarterList(l));
        const reconciled = mergeCollections({
          localLists: hasIncomingLists
            ? state.lists.filter((l) => !isPristineStarterList(l))
            : state.lists,
          incomingLists: bundle.lists,
          localDeletedListIds: state.deletedListIds || {},
          incomingDeletedListIds: bundle.deletedListIds || {},
          maxLists: getMaxListCount(),
        });

        // mergeCollections only sees owned lists. Joined live lists (live_*)
        // are rooms, not collection data — they keep their carousel slot
        // instead of vanishing on every sync.
        const merged = new Map(
          reconciled.lists.map((l, index) => [
            l.id,
            normalizeListRecord(l, index),
          ]),
        );
        const normalizedLists = [];
        for (const list of state.lists) {
          if (list.id.startsWith("live_")) {
            normalizedLists.push(list);
          } else if (merged.has(list.id)) {
            normalizedLists.push(merged.get(list.id));
            merged.delete(list.id);
          }
        }
        normalizedLists.push(...merged.values());

        let activeListId = state.activeListId;
        if (
          (hadOnlyStarter && normalizedLists.length > 0) ||
          !normalizedLists.some((l) => l.id === activeListId)
        ) {
          activeListId = normalizedLists[0]?.id || null;
        }

        mergeResult = {
          ok: true,
          listsCount: normalizedLists.length,
          overflowCount: reconciled.overflowCount,
          hasLocalDifferences: Boolean(reconciled.hasLocalDifferences),
        };

        return {
          ...state,
          lists: normalizedLists,
          deletedListIds: reconciled.deletedListIds,
          activeListId,
        };
      }),
    );

    persistCriticalChange();
    return mergeResult;
  }

  function resetAfterRecovery() {
    if (!browser) return;
    _recoveryMode = false;
    try {
      localStorage.removeItem(STORAGE_KEYS.LISTS_SNAPSHOT);
      localStorage.removeItem(STORAGE_KEYS.LISTS);
      localStorage.removeItem(STORAGE_KEYS.ACTIVE_LIST_ID);
      localStorage.removeItem(STORAGE_KEYS.LISTS_VERSION);
      localStorage.removeItem(STORAGE_KEYS.DELETED_LIST_IDS);
    } catch {
      // Best effort; reload re-initializes from whatever remains.
    }
    window.location.reload();
  }

  // Initialize when created
  initialize();

  return {
    subscribe,
    initialize,
    addList,
    deleteList,
    setActiveList,
    keepSharedList,
    addItem,
    addItems,
    toggleItem,
    addSubItem,
    toggleSubItem,
    removeSubItem,
    promoteSubItem,
    editItem,
    removeItem,
    moveItem,
    clearList,
    renameList,
    upsertList,
    reorderItems,
    getAllTags,
    persistToStorage,
    exportCollectionBundle,
    importCollectionBundle,
    getRecoveryBackup: () => (_recoveryMode ? _recoveryRaw : null),
    isRecoveryMode: () => _recoveryMode,
    resetAfterRecovery,
  };
}

// Create the store instance
export const listsStore = createListsStore();

// Derived store for the currently active list
export const activeList = derived(listsStore, ($listsStore) => {
  if (!$listsStore.activeListId) return null;
  return (
    $listsStore.lists.find((list) => list.id === $listsStore.activeListId) ||
    null
  );
});

// Derived store for the items in the active list
export const activeListItems = derived(activeList, ($activeList) =>
  $activeList ? $activeList.items : [],
);
