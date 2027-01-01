/**
 * Live Lists Service
 *
 * Layers PartyKit live collaboration on top of the existing listsStore.
 * ZipList syncs compact full-list snapshots; that keeps the protocol simple
 * and portable while the product list sizes stay intentionally small.
 */

import { get } from "svelte/store";
import { listsStore } from "../lists/listsStore.js";
import {
  createLiveList,
  connectToLiveList,
  sendUpdate,
  disconnectFromLiveList,
  generateShareUrl,
  generatePhraseShareUrl,
  isLiveCollaborationAvailable as isPartyKitAvailable,
} from "./partyService.js";
import { getPresenceStore, cleanupPresenceStore } from "./presenceStore.js";
import { generateSyncPhrase, deriveRoomIdFromPhrase } from "./syncPhrase.js";
import { getTypingStore, cleanupTypingStore } from "./typingStore.js";
import {
  LIVE_CLOSE_CODES,
  LIVE_LIST_LIMITS,
  LIVE_MESSAGE_TYPES,
  sanitizeLiveListData,
} from "./liveListProtocol.js";
import { mergeSingleItem, mergeTombstones } from "../lists/listMergeService.js";
import {
  getLiveActivityStore,
  cleanupLiveActivityStore,
} from "./liveActivityStore.js";

const activeConnections = new Map();
const remoteSyncingLists = new Set();
const LIVE_JOIN_TIMEOUT_MS = 12000;

// Server-initiated closes that mean the room is gone for good. Without this,
// partysocket reconnects forever against a room that keeps closing it — the
// user thinks they're still collaborating while nothing syncs.
const TERMINAL_CLOSE_CODES = new Set([
  LIVE_CLOSE_CODES.ROOM_NOT_FOUND,
  LIVE_CLOSE_CODES.ROOM_EXPIRED,
  LIVE_CLOSE_CODES.ROOM_FULL,
  1008, // policy violation (wrong/changed password)
]);

function announceLiveNotice(message, success = false) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("ziplist-list-notice", {
      detail: { message, success },
    }),
  );
}

function getSenderWithId(sender) {
  return sender &&
    typeof sender === "object" &&
    typeof sender.id === "string" &&
    sender.id
    ? sender
    : null;
}

// Violet on purpose, and deliberately NOT one of the three LIST_COLOR_PRESETS
// (blue / pink / yellow). This placeholder is a list you're VISITING, and the
// free tier caps you at three of your own — so borrowing lists[0]'s colour, as
// this used to, guaranteed a visited list looked like a duplicate of one you
// already had. A colour outside the rotation says "this one isn't yours".
const VISITOR_LIST_COLORS = {
  color: "violet",
  primaryColor: "#a970ea",
  accentColor: "#c9a3f2",
  glowColor: "rgba(169, 112, 234, 0.3)",
};

function createPlaceholderList(listId, seedList = null, roomId = null) {
  return {
    id: listId,
    name: seedList?.name || "Live List",
    color: seedList?.color || VISITOR_LIST_COLORS.color,
    primaryColor: seedList?.primaryColor || VISITOR_LIST_COLORS.primaryColor,
    accentColor: seedList?.accentColor || VISITOR_LIST_COLORS.accentColor,
    glowColor: seedList?.glowColor || VISITOR_LIST_COLORS.glowColor,
    items: Array.isArray(seedList?.items) ? seedList.items : [],
    createdAt: seedList?.createdAt || new Date().toISOString(),
    updatedAt: seedList?.updatedAt || new Date().toISOString(),
    liveRoomId: roomId,
    isLive: true,
  };
}

function getListSnapshot(listId) {
  return get(listsStore).lists.find((list) => list.id === listId) || null;
}

function getTimestamp(value) {
  const timestamp = Date.parse(value || "");
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function withRemoteSync(listId, callback) {
  remoteSyncingLists.add(listId);
  try {
    callback();
  } finally {
    remoteSyncingLists.delete(listId);
  }
}

function getItemStamp(item) {
  if (!item) return 0;
  let ts = typeof item.updatedAt === "number" ? item.updatedAt : 0;
  if (typeof item.checkedAt === "number" && item.checkedAt > ts) {
    ts = item.checkedAt;
  }
  const comp = Date.parse(item.completedAt) || 0;
  if (comp > ts) ts = comp;
  if (Array.isArray(item.subItems)) {
    for (const s of item.subItems) {
      if (typeof s?.updatedAt === "number" && s.updatedAt > ts) {
        ts = s.updatedAt;
      }
    }
  }
  return ts;
}

function mergeIncomingLiveSnapshot(existing, incoming) {
  const mergedDeletedItemIds = mergeTombstones(
    existing.deletedItemIds,
    incoming.deletedItemIds,
  );
  const incomingUpdatedMs = getTimestamp(incoming.updatedAt);
  const existingById = new Map((existing.items || []).map((i) => [i.id, i]));
  const incomingIds = new Set();
  const mergedItems = [];
  let retainedNewerLocalState = false;

  // Preserve incoming order (so remote drag-reorder & shuffle win immediately),
  // while field/sub-item merging shared items so concurrent toggles never clobber.
  for (const incomingItem of incoming.items || []) {
    if (!incomingItem?.id) continue;
    incomingIds.add(incomingItem.id);
    const deletedAt = mergedDeletedItemIds[incomingItem.id] || 0;
    const localItem = existingById.get(incomingItem.id);
    const latestActive = Math.max(
      getItemStamp(localItem),
      getItemStamp(incomingItem),
    );
    if (deletedAt > 0 && deletedAt >= latestActive) {
      retainedNewerLocalState = true;
      continue;
    }

    if (localItem) {
      const merged = mergeSingleItem(localItem, incomingItem);
      if (JSON.stringify(merged) !== JSON.stringify(incomingItem)) {
        // Check if merge kept any local-only or strictly newer local state
        if (
          getItemStamp(merged) > getItemStamp(incomingItem) ||
          (merged.subItems?.length || 0) !==
            (incomingItem.subItems?.length || 0) ||
          (merged.subItems || []).some((ms) => {
            const incSub = (incomingItem.subItems || []).find(
              (s) => s.id === ms.id,
            );
            return (
              !incSub || ms.done !== incSub.done || ms.text !== incSub.text
            );
          }) ||
          merged.checked !== incomingItem.checked ||
          merged.text !== incomingItem.text
        ) {
          retainedNewerLocalState = true;
        }
      }
      mergedItems.push(merged);
    } else {
      mergedItems.push(incomingItem);
    }
  }

  // The server caps snapshots at MAX_ITEMS. When it does, local-only items
  // beyond the cap are overflow — never treat server truncation as a deletion.
  const incomingAtCap =
    (incoming.items || []).length >= LIVE_LIST_LIMITS.MAX_ITEMS;

  // Keep local-only items if they are newer than the peer's snapshot and not
  // tombstoned — or if the server snapshot was simply truncated by its cap.
  for (const localItem of existing.items || []) {
    if (!localItem?.id || incomingIds.has(localItem.id)) continue;
    const deletedAt = mergedDeletedItemIds[localItem.id] || 0;
    const localStamp = getItemStamp(localItem);
    if (deletedAt > 0 && deletedAt >= localStamp) continue;
    if (incomingAtCap || localStamp > incomingUpdatedMs) {
      mergedItems.push(localItem);
      retainedNewerLocalState = true;
    }
  }

  return {
    mergedList: {
      ...incoming,
      items: mergedItems,
      deletedItemIds: mergedDeletedItemIds,
      updatedAt: retainedNewerLocalState
        ? new Date(Math.max(Date.now(), incomingUpdatedMs + 1)).toISOString()
        : incoming.updatedAt,
    },
    retainedNewerLocalState,
  };
}

function upsertLiveList(listId, roomId, listData, options = {}) {
  if (!listData) return false;

  const existing = getListSnapshot(listId);
  let nextData = listData;
  let retainedNewerLocalState = false;

  if (
    options.merge &&
    existing &&
    Array.isArray(existing.items) &&
    existing.items.length > 0
  ) {
    const merged = mergeIncomingLiveSnapshot(existing, listData);
    nextData = merged.mergedList;
    retainedNewerLocalState = merged.retainedNewerLocalState;
  }

  listsStore.upsertList(
    {
      ...nextData,
      id: listId,
      liveRoomId: roomId,
      isLive: true,
      ...(existing?.liveSyncPhrase
        ? { liveSyncPhrase: existing.liveSyncPhrase }
        : {}),
      ...(existing?.livePasscode
        ? { livePasscode: existing.livePasscode }
        : {}),
      ...(existing?.liveLifespan
        ? { liveLifespan: existing.liveLifespan }
        : {}),
    },
    listId,
  );

  return retainedNewerLocalState;
}

function sendListSnapshot(listId, socket) {
  const list = getListSnapshot(listId);
  if (!list) return false;
  return sendUpdate(socket, LIVE_MESSAGE_TYPES.LIST_UPDATE, list);
}

function getJoinError(event) {
  return (
    event?.reason ||
    "Could not join that live list. Check the link and try again."
  );
}

function createJoinError(event) {
  const error = new Error(getJoinError(event));

  if (event?.code === LIVE_CLOSE_CODES.ROOM_EXPIRED) {
    error.code = "room_expired";
    error.message = "This live room has popped.";
  } else if (event?.code === LIVE_CLOSE_CODES.ROOM_NOT_FOUND) {
    error.code = "room_not_found";
  } else if (event?.code === LIVE_CLOSE_CODES.ROOM_FULL) {
    error.code = "room_full";
    error.message =
      "That list is full (up to six people). Try again when someone leaves.";
  } else if (event?.code === 1008) {
    error.code = "wrong_password";
    error.message = "Enter the passcode to open this shared list.";
  }

  return error;
}

/**
 * Make a list live by creating a PartyKit room and connecting to it.
 * @param {string} listId
 * @param {string} [password]
 * @returns {Promise<{roomId: string, shareUrl: string}>}
 */
export async function makeLive(
  listId,
  password = null,
  desiredRoomId = null,
  lifespan = null,
) {
  const listData = getListSnapshot(listId);

  if (!listData) {
    throw new Error(`List ${listId} not found`);
  }

  // Rejoin before creating. Without this, a second call mints a fresh room and
  // hands out its link while the sender stays wired to the old one — two rooms
  // for one list, and the recipient never hears about the new address.
  const existingRoom = getRoomId(listId);
  if (existingRoom && !desiredRoomId) {
    await connectToLive(listId, existingRoom, password);
    return {
      roomId: existingRoom,
      shareUrl: generateShareUrl(existingRoom, password),
    };
  }

  const { roomId } = await createLiveList(
    listData,
    password,
    desiredRoomId,
    lifespan,
  );
  await connectToLive(listId, roomId, password);

  const cleanPassword =
    typeof password === "string" && password.trim() ? password.trim() : null;
  const current = getListSnapshot(listId);
  if (current) {
    listsStore.upsertList(
      {
        ...current,
        liveRoomId: roomId,
        isLive: true,
        livePasscode: cleanPassword || undefined,
        liveLifespan: lifespan || undefined,
      },
      listId,
    );
  }

  return {
    roomId,
    shareUrl: generateShareUrl(roomId, cleanPassword),
  };
}

// ── Carry a list to another device with four words ──────────────────────
// Both halves lean entirely on the live-list rig that already works: sync is
// just a live room whose id came from a phrase instead of a random uuid.

export async function startPhraseSync(
  listId,
  pregeneratedPhrase = null,
  options = {},
) {
  const phrase = pregeneratedPhrase || generateSyncPhrase();
  const roomId = await deriveRoomIdFromPhrase(phrase);
  if (!roomId) throw new Error("Could not build a sync phrase.");

  const cleanPassword =
    typeof options?.password === "string" && options.password.trim()
      ? options.password.trim()
      : null;
  const lifespan = options?.lifespan || null;

  await makeLive(listId, cleanPassword, roomId, lifespan);

  // Remember the words (and owner's passcode/lifespan locally). The room id can
  // always be re-derived from the phrase, and livePasscode never leaves this device.
  const current = getListSnapshot(listId);
  if (current) {
    listsStore.upsertList(
      {
        ...current,
        liveSyncPhrase: phrase,
        livePasscode: cleanPassword || undefined,
        liveLifespan: lifespan || undefined,
      },
      listId,
    );
  }

  // Deliberately omit ?pwd= from phrase share URLs so passcode-gated rooms
  // actually require guests to enter the passcode (shared separately via the
  // Live Room modal's passcode chip) instead of leaking credentials in the URL.
  return {
    phrase,
    roomId,
    shareUrl: generatePhraseShareUrl(phrase),
  };
}

export async function joinByPhrase(phrase) {
  const roomId = await deriveRoomIdFromPhrase(phrase);
  if (!roomId) return { success: false, reason: "invalid" };

  const listId = `live_${roomId}`;
  try {
    await connectToLive(listId, roomId, null);
    const current = getListSnapshot(listId);
    if (current) {
      listsStore.upsertList({ ...current, liveSyncPhrase: phrase }, listId);
    }
    return { success: true, listId, roomId };
  } catch (error) {
    // A wrong phrase is an unremarkable typo, not a fault worth shouting about.
    return { success: false, reason: "not-found", error };
  }
}

/**
 * Connect a local list record to an existing live room.
 * Resolves only after the room sends its initial list state.
 * @param {string} listId
 * @param {string} roomId
 * @param {string} [password]
 * @returns {Promise<void>}
 */
export async function connectToLive(listId, roomId, password = null) {
  const existingConnection = activeConnections.get(listId);
  if (existingConnection) {
    // Reuse only if it's the SAME room. Returning a connection pointed at a
    // different room reports success while leaving the caller wired to the old
    // one — the quiet half of how one list ends up split across two rooms.
    if (existingConnection.roomId === roomId) {
      return existingConnection.readyPromise || Promise.resolve();
    }
    disconnectFromLive(listId);
  }

  if (!getListSnapshot(listId)) {
    listsStore.upsertList(createPlaceholderList(listId, null, roomId), listId);
  }

  const presenceStore = getPresenceStore(listId);
  const typingStore = getTypingStore(listId);
  const activityStore = getLiveActivityStore(listId);
  const connection = {
    socket: null,
    roomId,
    unsubscribe: null,
    initialized: false,
    readyPromise: null,
  };

  let socket;
  let settleReady;
  let failReady;
  let readySettled = false;
  let readyTimeoutId;

  function finishReady(callback) {
    if (readySettled) return;

    readySettled = true;
    clearTimeout(readyTimeoutId);
    callback();
  }

  const readyPromise = new Promise((resolve, reject) => {
    settleReady = () => finishReady(resolve);
    failReady = (error) => finishReady(() => reject(error));
  });

  // Safety valve: if socket creation throws synchronously below, nothing ever
  // awaits this promise — keep its rejection from becoming unhandled. Real
  // awaiters still receive the rejection.
  readyPromise.catch(() => {});

  connection.readyPromise = readyPromise;

  // Register before any async work so a second connect call during the join
  // window reuses this connection instead of opening a duplicate socket.
  activeConnections.set(listId, connection);
  readyTimeoutId = setTimeout(() => {
    failReady(
      new Error(
        "Live list took too long to respond. Check the link and retry.",
      ),
    );
  }, LIVE_JOIN_TIMEOUT_MS);

  try {
    socket = connectToLiveList(
      roomId,
      {
        onInit: (serverListData) => {
          const safeData = sanitizeLiveListData(serverListData);
          if (!safeData) {
            failReady(new Error("Live list not found."));
            return;
          }

          const localList = getListSnapshot(listId);
          const hasLocalContent = Boolean(
            localList &&
            (!localList.id || !localList.id.startsWith("live_")
              ? true
              : (localList.items?.length || 0) > 0),
          );
          let shouldPushLocal = false;

          if (hasLocalContent) {
            // Bidirectional merge even on first init/reload: an older server
            // snapshot must not tombstone newer local items (offline edits),
            // and local overflow past the server cap must survive.
            withRemoteSync(listId, () => {
              shouldPushLocal = upsertLiveList(listId, roomId, safeData, {
                merge: true,
              });
            });
          } else {
            withRemoteSync(listId, () => {
              upsertLiveList(listId, roomId, safeData);
            });
          }

          connection.initialized = true;
          if (shouldPushLocal) sendListSnapshot(listId, socket);
          settleReady();
        },

        onUpdate: (message) => {
          // The server sanitizes before broadcasting, but don't trust the wire
          // shape blindly — re-validate list payloads and require a well-formed
          // sender before dereferencing it.
          const sender = getSenderWithId(message.sender);

          withRemoteSync(listId, () => {
            switch (message.type) {
              case LIVE_MESSAGE_TYPES.LIST_UPDATE: {
                const safeData = sanitizeLiveListData(message.data);
                if (safeData) {
                  const shouldReconcileBroadcast = upsertLiveList(
                    listId,
                    roomId,
                    safeData,
                    { merge: true },
                  );
                  if (shouldReconcileBroadcast) {
                    sendListSnapshot(listId, socket);
                  }
                }
                break;
              }

              case LIVE_MESSAGE_TYPES.TYPING_START:
                if (sender) {
                  typingStore.startTyping(sender);
                }
                break;

              case LIVE_MESSAGE_TYPES.TYPING_STOP:
                if (sender) {
                  typingStore.stopTyping(sender.id);
                }
                break;

              case LIVE_MESSAGE_TYPES.DRAFT_UPDATE:
                if (sender) {
                  activityStore.updateDraft(sender, message.data);
                }
                break;

              case LIVE_MESSAGE_TYPES.DRAFT_CLEAR:
                if (sender) {
                  activityStore.clearDraft(sender.id);
                }
                break;

              case LIVE_MESSAGE_TYPES.ITEM_FOCUS:
                if (sender) {
                  activityStore.setItemFocus(sender, message.data);
                }
                break;

              case LIVE_MESSAGE_TYPES.HEART:
                // Transient by nature — no store, no TTL to prune. The same
                // window-event channel the list notices already ride on.
                if (sender && typeof window !== "undefined") {
                  window.dispatchEvent(
                    new CustomEvent("ziplist-heart", {
                      detail: { listId, sender },
                    }),
                  );
                }
                break;

              case LIVE_MESSAGE_TYPES.ITEM_CHECKED:
                if (sender && typeof window !== "undefined") {
                  window.dispatchEvent(
                    new CustomEvent("ziplist-item-checked", {
                      detail: { listId, sender, itemId: message.data?.itemId },
                    }),
                  );
                }
                break;

              case LIVE_MESSAGE_TYPES.VOICE_ACTIVITY:
                if (sender) {
                  activityStore.setVoiceActivity(sender, message.data);
                }
                break;
            }
          });
        },

        onPresence: (users) => {
          const roster = Array.isArray(users) ? users : [];
          presenceStore.setUsers(roster);

          // Presence is authoritative for who's here. Sweep activity
          // indicators from anyone who left so a dropped connection can't
          // leave a ghost "still typing/recording" badge hanging around
          // until its TTL expires (voice badges live up to 45s).
          const presentIds = new Set(roster.map((user) => user.id));
          for (const user of get(typingStore)) {
            if (!presentIds.has(user.id)) typingStore.stopTyping(user.id);
          }
          const activity = get(activityStore);
          for (const entry of [
            ...activity.drafts,
            ...activity.focuses,
            ...activity.voices,
          ]) {
            if (!presentIds.has(entry.id)) activityStore.clearUser(entry.id);
          }
        },

        onDisconnect: (event) => {
          if (!connection.initialized) {
            failReady(createJoinError(event));
            return;
          }

          // The room can die mid-session (expiry, eviction, changed password).
          // Stop the reconnect loop and tell the user instead of silently
          // retrying against a room that keeps closing us.
          if (TERMINAL_CLOSE_CODES.has(event?.code)) {
            announceLiveNotice(
              event?.code === LIVE_CLOSE_CODES.ROOM_EXPIRED
                ? "This shared link has expired. The local list remains."
                : event?.code === LIVE_CLOSE_CODES.ROOM_FULL
                  ? "That list is full — six people is the limit. The local list remains."
                  : "Sharing ended for this list.",
            );
            disconnectFromLive(listId);
          }
        },

        onError: () => {
          if (!connection.initialized) {
            failReady(
              new Error("Could not connect to that live list. Try again soon."),
            );
          }
        },
      },
      password,
    );

    connection.socket = socket;

    await readyPromise;
    setupLocalChangeSync(listId, socket);
  } catch (error) {
    // Settles the ready promise if socket creation threw before any socket
    // event could — otherwise the join timeout would fire into nothing.
    failReady(error);
    disconnectFromLive(listId, { discardGuestList: true });
    throw error;
  }
}

function setupLocalChangeSync(listId, socket) {
  const connection = activeConnections.get(listId);
  if (!connection || connection.unsubscribe) return;

  connection.unsubscribe = listsStore.subscribe((state) => {
    if (remoteSyncingLists.has(listId)) return;

    const list = state.lists.find((candidate) => candidate.id === listId);
    if (!list) return;

    // The room truncates snapshots past MAX_ITEMS without telling anyone —
    // warn once so items don't just quietly stop reaching collaborators.
    if (
      (list.items?.length || 0) > LIVE_LIST_LIMITS.MAX_ITEMS &&
      !connection.warnedAboutItemCap
    ) {
      connection.warnedAboutItemCap = true;
      announceLiveNotice(
        `Live share syncs the first ${LIVE_LIST_LIMITS.MAX_ITEMS} items — extras stay on this device.`,
      );
    }

    sendUpdate(socket, LIVE_MESSAGE_TYPES.LIST_UPDATE, list);
  });
}

/**
 * @param {string} listId
 * @param {{discardGuestList?: boolean}} [options] - discardGuestList removes the
 *   placeholder that connectToLive created for a room you were only VISITING.
 *   Guarded on the `live_` prefix so it can never touch a list you actually own.
 */
export function disconnectFromLive(listId, options = {}) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  if (connection.unsubscribe) {
    connection.unsubscribe();
  }

  disconnectFromLiveList(connection.socket);
  cleanupPresenceStore(listId);
  cleanupTypingStore(listId);
  cleanupLiveActivityStore(listId);
  activeConnections.delete(listId);

  // A guest's list is a VIEW of someone else's, minted by connectToLive as a
  // placeholder. Nothing ever removed it, so every visit deposited a permanent
  // list in the visitor's carousel — and because the placeholder copies the
  // colour of lists[0], it arrived looking like a duplicate of a list they
  // already had. Two yellow lists, one of them a ghost.
  //
  // The `live_` guard matters: an owner's live list has its own real id, and a
  // room-change rebuild disconnects mid-flight expecting to reconnect. Neither
  // must ever be deleted here.
  if (
    options.discardGuestList &&
    typeof listId === "string" &&
    listId.startsWith("live_")
  ) {
    listsStore.deleteList(listId);
  }
}

export function broadcastTypingStart(listId) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.TYPING_START, {});
}

export function broadcastTypingStop(listId) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.TYPING_STOP, {});
}

export function broadcastDraftUpdate(listId, data = {}) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.DRAFT_UPDATE, data);
}

export function broadcastDraftClear(listId) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.DRAFT_CLEAR, {});
}

export function broadcastItemFocus(listId, itemId = null) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.ITEM_FOCUS, { itemId });
}

/**
 * Tap the heart. Fire-and-forget: no payload, no state, no history — if it
 * doesn't arrive, the moment has passed anyway.
 */
export function broadcastHeart(listId) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.HEART, {});
}

/** Someone ticked something off. Pure celebration — the state change rides
 *  in the list_update that follows. */
export function broadcastItemChecked(listId, itemId) {
  const connection = activeConnections.get(listId);
  if (!connection || !itemId) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.ITEM_CHECKED, { itemId });
}

export function broadcastVoiceActivity(listId, data = {}) {
  const connection = activeConnections.get(listId);
  if (!connection) return;

  sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.VOICE_ACTIVITY, data);
}

export function broadcastAvatarChange(newAvatar) {
  if (!newAvatar) return;
  for (const connection of activeConnections.values()) {
    if (connection?.socket) {
      if (connection.socket.partySocketOptions?.query) {
        connection.socket.partySocketOptions.query.avatar = newAvatar;
      }
      sendUpdate(connection.socket, LIVE_MESSAGE_TYPES.AVATAR_UPDATE, {
        avatar: newAvatar,
      });
    }
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("ziplist-avatar-changed", (event) => {
    if (event?.detail?.avatar) {
      broadcastAvatarChange(event.detail.avatar);
    }
  });
}

/**
 * Rejoin the room a list was already in, after a reload.
 *
 * `activeConnections` is an in-memory Map, so a refresh wipes every live
 * session while the list itself still carries `liveRoomId`/`isLive` in
 * localStorage. Nothing read those fields back, so both sides came back
 * looking un-live — and tapping "Go live" again called makeLive(), which
 * mints a BRAND NEW room id. That is why two people who were sharing a list
 * an hour ago end up in different rooms.
 *
 * Safe to call on every mount: connectToLive() no-ops when a connection
 * already exists, and a dead room closes with a terminal code that clears
 * the stale live flags rather than reconnecting forever.
 *
 * @param {string} listId
 * @returns {Promise<boolean>} true when a rejoin was attempted
 */
export async function resumeLive(listId) {
  if (!listId || activeConnections.has(listId)) return false;
  if (!isPartyKitAvailable()) return false;

  const list = getListSnapshot(listId);
  const roomId = list?.liveRoomId;
  if (!list?.isLive || !roomId) return false;

  try {
    await connectToLive(listId, roomId, list?.livePasscode || null);
    return true;
  } catch (error) {
    // The room is gone (expired/not found). Your OWN list drops its stale
    // live flags and goes back to plain local. A guest copy (live_* id,
    // upserted when you opened someone's share link) is just a husk once its
    // room dies — delete it, or every share link ever opened piles up as a
    // dead clone of the owner's list in the carousel.
    if (
      error?.code === "room_expired" ||
      error?.code === "room_not_found" ||
      error?.code === "wrong_password"
    ) {
      if (listId.startsWith("live_")) {
        listsStore.deleteList(listId);
      } else {
        listsStore.upsertList(
          {
            ...list,
            liveRoomId: null,
            liveSyncPhrase: null,
            livePasscode: undefined,
            liveLifespan: undefined,
            isLive: false,
          },
          listId,
        );
      }
      announceLiveNotice(
        error?.code === "wrong_password"
          ? "That live room's passcode no longer matched — switched back to local."
          : error.message || "That live room has popped.",
      );
    }
    return false;
  }
}

export function isLive(listId) {
  if (activeConnections.has(listId)) return true;
  // Persisted truth: a reload empties activeConnections, but the list still
  // belongs to its room until resumeLive() proves otherwise.
  const list = getListSnapshot(listId);
  return Boolean(list?.isLive && list?.liveRoomId);
}

export function getLiveListCount() {
  return activeConnections.size;
}

export function isLiveCollaborationAvailable() {
  return isPartyKitAvailable();
}

export function getRoomId(listId) {
  return (
    activeConnections.get(listId)?.roomId ||
    getListSnapshot(listId)?.liveRoomId ||
    null
  );
}

export function getShareUrl(listId, password = null) {
  if (!password) {
    const list = getListSnapshot(listId);
    if (list?.liveSyncPhrase) {
      return generatePhraseShareUrl(list.liveSyncPhrase);
    }
  }
  const roomId = getRoomId(listId);
  if (!roomId) return null;
  return generateShareUrl(roomId, password);
}
