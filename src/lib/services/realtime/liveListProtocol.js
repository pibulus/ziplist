const ROOM_PREFIX = "zl_";

export const LIVE_MESSAGE_TYPES = Object.freeze({
  INIT: "init",
  PRESENCE: "presence",
  LIST_UPDATE: "list_update",
  TYPING_START: "typing_start",
  TYPING_STOP: "typing_stop",
  DRAFT_UPDATE: "draft_update",
  DRAFT_CLEAR: "draft_clear",
  ITEM_FOCUS: "item_focus",
  VOICE_ACTIVITY: "voice_activity",
  HEART: "heart",
  ITEM_CHECKED: "item_checked",
  SYNC_ENVELOPE: "sync_envelope",
  AVATAR_UPDATE: "avatar_update",
});

export const LIVE_CLOSE_CODES = Object.freeze({
  ROOM_NOT_FOUND: 4004,
  ROOM_EXPIRED: 4005,
  ROOM_FULL: 4006,
});

// Six people in one list is where a live list still reads as a conversation.
// Past that the presence row becomes a crowd and full-snapshot edits get
// noisy, so the room refuses the seventh rather than degrading quietly.
export const LIVE_PEOPLE_LIMIT = 6;

export const LIVE_ROOM_TIERS = Object.freeze({
  FREE: "free",
  SUPPORTER: "supporter",
});

// A shared shopping list is not a 24-hour object. Free rooms expiring after one
// idle day was the third way a shared list drifted apart: the room popped, the
// owner saw the "Go live" button return, tapped it, and got a BRAND NEW room and
// link — which the other person never received. Seven days outlasts the actual
// use case. Supporters keep a year.
// NOTE: this constant is read by BOTH /api/live/create (Netlify) and
// worker/index.ts (Cloudflare DO worker), so changing it needs `npm run party:deploy`
// AND a Netlify deploy or the two disagree about when a room dies.
export const LIVE_ROOM_TTL_MS = Object.freeze({
  [LIVE_ROOM_TIERS.FREE]: 7 * 24 * 60 * 60 * 1000,
  [LIVE_ROOM_TIERS.SUPPORTER]: 365 * 24 * 60 * 60 * 1000,
});

export const LIVE_LIST_LIMITS = Object.freeze({
  MAX_ITEMS: 120,
  MAX_SUB_ITEMS: 25,
  MAX_ITEM_TEXT_LENGTH: 140,
  MAX_LIST_NAME_LENGTH: 64,
  MAX_ID_LENGTH: 128,
  MAX_COLOR_VALUE_LENGTH: 80,
  MAX_AVATAR_LENGTH: 48,
  MAX_ALIAS_LENGTH: 64,
  MAX_PASSWORD_LENGTH: 120,
  MAX_VOICE_STAGE_LENGTH: 32,
});

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeString(value, maxLength) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value)
    .replace(/\s+/g, " ")
    .split("")
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .trim()
    .slice(0, maxLength);
}

function normalizeTimestamp(value, fallback = new Date().toISOString()) {
  if (typeof value !== "string" && typeof value !== "number") return fallback;

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function normalizeOptionalString(value, maxLength) {
  const normalized = normalizeString(value, maxLength);
  return normalized || undefined;
}

// Any participant can send a live snapshot. A future-dated timestamp would
// make a tombstone outlive every real edit (now - time is negative, so it
// never prunes), so clamp to "now + small clock skew".
const MAX_LIVE_FUTURE_SKEW_MS = 5 * 60 * 1000;
function clampLiveTimestamp(value, now = Date.now()) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.min(value, now + MAX_LIVE_FUTURE_SKEW_MS);
}

function sanitizeLiveItem(item, index) {
  if (!isRecord(item)) return null;

  const id = normalizeString(item.id, LIVE_LIST_LIMITS.MAX_ID_LENGTH);
  const text = normalizeString(
    item.text,
    LIVE_LIST_LIMITS.MAX_ITEM_TEXT_LENGTH,
  );

  if (!id || !text) return null;

  const sanitized = {
    id,
    text,
    checked: item.checked === true,
  };

  if (Number.isFinite(item.order)) {
    sanitized.order = item.order;
  } else {
    sanitized.order = index;
  }

  const completedAt = normalizeOptionalString(item.completedAt, 40);
  if (completedAt) {
    sanitized.completedAt = completedAt;
  }

  // Preserve numeric LWW merge & added-order timestamps across live-room snapshots
  // so Passport Device Sync never mistakes live items for timestamp-0 zombies.
  const addedAt = clampLiveTimestamp(item.addedAt);
  if (addedAt !== null) sanitized.addedAt = addedAt;
  const updatedAt = clampLiveTimestamp(item.updatedAt);
  if (updatedAt !== null) sanitized.updatedAt = updatedAt;
  const checkedAt = clampLiveTimestamp(item.checkedAt);
  if (checkedAt !== null) sanitized.checkedAt = checkedAt;

  // This sanitiser is a WHITELIST — anything not copied here is erased on every
  // remote frame. Tags added to the store without this line would vanish the
  // moment a shared list synced, which is the same shape as the bug that used
  // to wipe notes and whiteboard state off ProMapper's cards.
  if (Array.isArray(item.tags) && item.tags.length) {
    const tags = item.tags
      .map((t) =>
        String(t ?? "")
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_-]/gu, "")
          .slice(0, 20),
      )
      .filter(Boolean)
      .slice(0, 4);
    if (tags.length) sanitized.tags = tags;
  }

  // Strictly 1-level-deep sub-items ("Unzipped" cards). Whitelisted explicitly
  // so live rooms never strip nested steps on broadcast.
  if (Array.isArray(item.subItems) && item.subItems.length) {
    const subItems = item.subItems
      .slice(0, LIVE_LIST_LIMITS.MAX_SUB_ITEMS)
      .map((sub) => {
        if (!isRecord(sub)) return null;
        const subId = normalizeString(sub.id, LIVE_LIST_LIMITS.MAX_ID_LENGTH);
        const subText = normalizeString(
          sub.text,
          LIVE_LIST_LIMITS.MAX_ITEM_TEXT_LENGTH,
        );
        if (!subId || !subText) return null;
        const cleanSub = {
          id: subId,
          text: subText,
          done: sub.done === true,
        };
        const subUpdatedAt = clampLiveTimestamp(sub.updatedAt);
        if (subUpdatedAt !== null) cleanSub.updatedAt = subUpdatedAt;
        return cleanSub;
      })
      .filter(Boolean);
    if (subItems.length) sanitized.subItems = subItems;
  }

  // Preserve per-parent sub-item deletion tombstones so deleted steps never
  // resurrect as zombies when merging across devices or live peers.
  if (isRecord(item.deletedSubItemIds)) {
    const cleanSubTombstones = {};
    let count = 0;
    for (const [subId, ts] of Object.entries(item.deletedSubItemIds)) {
      if (count >= 50) break;
      const cleanId = normalizeString(subId, LIVE_LIST_LIMITS.MAX_ID_LENGTH);
      const cleanTs = clampLiveTimestamp(ts);
      if (cleanId && cleanTs !== null) {
        cleanSubTombstones[cleanId] = cleanTs;
        count += 1;
      }
    }
    if (count > 0) sanitized.deletedSubItemIds = cleanSubTombstones;
  }

  return sanitized;
}

export function generateLiveRoomId() {
  const randomId = globalThis.crypto?.randomUUID?.();
  if (!randomId) {
    throw new Error("Secure random IDs are not available.");
  }

  return `${ROOM_PREFIX}${randomId}`;
}

export function sanitizeAvatar(value) {
  return normalizeString(value, LIVE_LIST_LIMITS.MAX_AVATAR_LENGTH) || "Guest";
}

export function sanitizeLivePassword(value) {
  return normalizeOptionalString(value, LIVE_LIST_LIMITS.MAX_PASSWORD_LENGTH);
}

function normalizeLiveRoomTier(value) {
  return value === LIVE_ROOM_TIERS.SUPPORTER
    ? LIVE_ROOM_TIERS.SUPPORTER
    : LIVE_ROOM_TIERS.FREE;
}

function getRoomTtlMs(tier) {
  return LIVE_ROOM_TTL_MS[normalizeLiveRoomTier(tier)];
}

export function createLiveRoomMetadata(input = {}) {
  const now = new Date().toISOString();
  const tier = normalizeLiveRoomTier(input.tier);
  const createdAt = normalizeTimestamp(input.createdAt, now);
  const lastActiveAt = normalizeTimestamp(input.lastActiveAt, now);
  const updatedAt = normalizeTimestamp(input.updatedAt, lastActiveAt);
  const fallbackExpiry = new Date(
    new Date(lastActiveAt).getTime() + getRoomTtlMs(tier),
  ).toISOString();
  const expiresAt = normalizeTimestamp(input.expiresAt, fallbackExpiry);

  return {
    createdAt,
    updatedAt,
    lastActiveAt,
    expiresAt,
    tier,
    alias: normalizeOptionalString(
      input.alias,
      LIVE_LIST_LIMITS.MAX_ALIAS_LENGTH,
    ),
  };
}

export function touchLiveRoomMetadata(input = {}) {
  const now = new Date().toISOString();
  const tier = normalizeLiveRoomTier(input.tier);

  // Preserve an explicit stored expiresAt (e.g. a 24h room chosen by the host)
  // instead of overwriting it with the tier default on every join/update.
  return createLiveRoomMetadata({
    ...input,
    tier,
    updatedAt: now,
    lastActiveAt: now,
    ...(input.expiresAt
      ? { expiresAt: input.expiresAt }
      : { expiresAt: new Date(Date.now() + getRoomTtlMs(tier)).toISOString() }),
  });
}

export function isLiveRoomExpired(metadata, now = Date.now()) {
  if (!metadata?.expiresAt) return false;

  const expiresAt = Date.parse(metadata.expiresAt);
  return !Number.isNaN(expiresAt) && expiresAt <= now;
}

export function sanitizeLiveListData(input) {
  if (!isRecord(input) || !Array.isArray(input.items)) return null;

  const id = normalizeString(input.id, LIVE_LIST_LIMITS.MAX_ID_LENGTH);
  if (!id) return null;

  const name =
    normalizeString(input.name, LIVE_LIST_LIMITS.MAX_LIST_NAME_LENGTH) ||
    "Live List";
  const createdAt = normalizeTimestamp(input.createdAt);
  const updatedAt = normalizeTimestamp(input.updatedAt, createdAt);
  const items = input.items
    .slice(0, LIVE_LIST_LIMITS.MAX_ITEMS)
    .map(sanitizeLiveItem)
    .filter(Boolean);

  // These values reach CSS custom properties in list cards. A length cap
  // alone still permits `red; position:fixed` from a forged shared snapshot.
  const hexColor = (value) => {
    const color = normalizeOptionalString(
      value,
      LIVE_LIST_LIMITS.MAX_COLOR_VALUE_LENGTH,
    );
    return /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(color || "")
      ? color
      : undefined;
  };
  const glow = normalizeOptionalString(
    input.glowColor,
    LIVE_LIST_LIMITS.MAX_COLOR_VALUE_LENGTH,
  );

  let deletedItemIds;
  if (isRecord(input.deletedItemIds)) {
    const cleanDeleted = {};
    let count = 0;
    for (const [itemId, ts] of Object.entries(input.deletedItemIds)) {
      if (count >= 200) break;
      const cleanId = normalizeString(itemId, LIVE_LIST_LIMITS.MAX_ID_LENGTH);
      const cleanTs = clampLiveTimestamp(ts);
      if (cleanId && cleanTs !== null) {
        cleanDeleted[cleanId] = cleanTs;
        count += 1;
      }
    }
    if (count > 0) deletedItemIds = cleanDeleted;
  }

  return {
    id,
    name,
    color: /^[a-z-]{1,24}$/.test(input.color || "") ? input.color : undefined,
    primaryColor: hexColor(input.primaryColor),
    accentColor: hexColor(input.accentColor),
    glowColor:
      /^rgba\(\s*(?:\d{1,3}\s*,\s*){3}(?:0(?:\.\d+)?|1(?:\.0+)?)\s*\)$/.test(
        glow || "",
      )
        ? glow
        : undefined,
    items,
    ...(deletedItemIds ? { deletedItemIds } : {}),
    createdAt,
    updatedAt,
  };
}

function normalizeDraftData(data) {
  if (!isRecord(data)) return null;

  const text = normalizeString(
    data.text,
    LIVE_LIST_LIMITS.MAX_ITEM_TEXT_LENGTH,
  );
  const mode = data.mode === "voice" ? "voice" : "typing";
  const itemId = normalizeOptionalString(
    data.itemId,
    LIVE_LIST_LIMITS.MAX_ID_LENGTH,
  );

  return {
    text,
    mode,
    itemId,
  };
}

function normalizeItemFocusData(data) {
  if (!isRecord(data)) return null;

  return {
    itemId:
      normalizeOptionalString(data.itemId, LIVE_LIST_LIMITS.MAX_ID_LENGTH) ||
      null,
  };
}

function normalizeVoiceActivityData(data) {
  if (!isRecord(data)) return null;

  return {
    active: data.active === true,
    stage:
      normalizeOptionalString(
        data.stage,
        LIVE_LIST_LIMITS.MAX_VOICE_STAGE_LENGTH,
      ) || "recording",
  };
}

export function sanitizeSyncEnvelope(input) {
  if (!isRecord(input)) return null;
  if (typeof input.iv !== "string" || !input.iv || input.iv.length > 64)
    return null;
  // Stay safely beneath Cloudflare SQLite DO's 128 KiB per-value KV ceiling.
  if (typeof input.ct !== "string" || !input.ct || input.ct.length > 120_000)
    return null;
  const updatedAt =
    typeof input.updatedAt === "number" ? input.updatedAt : Date.now();
  const envelope = {
    type: LIVE_MESSAGE_TYPES.SYNC_ENVELOPE,
    version: Number(input.version) || 1,
    iv: input.iv,
    ct: input.ct,
    updatedAt,
  };
  if (typeof input.salt === "string" && input.salt.length <= 64) {
    envelope.salt = input.salt;
  }
  return envelope;
}

export function normalizeLiveMessage(input) {
  if (!isRecord(input)) return null;

  switch (input.type) {
    case LIVE_MESSAGE_TYPES.SYNC_ENVELOPE:
      return sanitizeSyncEnvelope(input);

    case LIVE_MESSAGE_TYPES.LIST_UPDATE: {
      const data = sanitizeLiveListData(input.data);
      return data ? { type: LIVE_MESSAGE_TYPES.LIST_UPDATE, data } : null;
    }

    case LIVE_MESSAGE_TYPES.TYPING_START:
      return { type: LIVE_MESSAGE_TYPES.TYPING_START, data: {} };

    case LIVE_MESSAGE_TYPES.TYPING_STOP:
      return { type: LIVE_MESSAGE_TYPES.TYPING_STOP, data: {} };

    case LIVE_MESSAGE_TYPES.DRAFT_UPDATE: {
      const data = normalizeDraftData(input.data);
      return data ? { type: LIVE_MESSAGE_TYPES.DRAFT_UPDATE, data } : null;
    }

    case LIVE_MESSAGE_TYPES.DRAFT_CLEAR:
      return { type: LIVE_MESSAGE_TYPES.DRAFT_CLEAR, data: {} };

    case LIVE_MESSAGE_TYPES.ITEM_FOCUS: {
      const data = normalizeItemFocusData(input.data);
      return data ? { type: LIVE_MESSAGE_TYPES.ITEM_FOCUS, data } : null;
    }

    case LIVE_MESSAGE_TYPES.ITEM_CHECKED: {
      // Which line got ticked. The list_update carrying the actual state
      // change rides separately — this is only the celebration.
      const data = normalizeItemFocusData(input.data);
      return data?.itemId
        ? { type: LIVE_MESSAGE_TYPES.ITEM_CHECKED, data }
        : null;
    }

    case LIVE_MESSAGE_TYPES.HEART:
      // No payload — a heart is just "someone tapped it", and the server
      // stamps who. Nothing to validate, nothing to store, nothing to leak.
      return { type: LIVE_MESSAGE_TYPES.HEART, data: {} };

    case LIVE_MESSAGE_TYPES.VOICE_ACTIVITY: {
      const data = normalizeVoiceActivityData(input.data);
      return data ? { type: LIVE_MESSAGE_TYPES.VOICE_ACTIVITY, data } : null;
    }

    case LIVE_MESSAGE_TYPES.AVATAR_UPDATE: {
      const avatar = sanitizeAvatar(input.avatar || input.data?.avatar);
      return avatar ? { type: LIVE_MESSAGE_TYPES.AVATAR_UPDATE, avatar } : null;
    }

    default:
      return null;
  }
}
