// ═══════════════════════════════════════════════════════════════════════════
// 🔀 listMergeService — Deterministic Two-Way Field Merge with 30d Tombstones
// ═══════════════════════════════════════════════════════════════════════════
// Standardized across ZipList and the fleet.
// Implements an LWW-Element-Set with field-level Last-Write-Wins and
// 30-day tombstones to permanently prevent zombie-item resurrections.

export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Normalize an item's updated timestamp into epoch milliseconds.
 */
export function getItemTimestamp(item) {
  if (!item) return 0;
  if (typeof item.updatedAt === "number" && !Number.isNaN(item.updatedAt)) {
    return item.updatedAt;
  }
  const parsed = Date.parse(
    item.updatedAt || item.completedAt || item.addedAt || 0,
  );
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Normalize a list's updated timestamp into epoch milliseconds.
 */
export function getListTimestamp(list) {
  if (!list) return 0;
  if (typeof list.updatedAt === "number" && !Number.isNaN(list.updatedAt)) {
    return list.updatedAt;
  }
  const parsed = Date.parse(list.updatedAt || list.createdAt || 0);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Clean tombstones older than 30 days to keep local storage bounded.
 */
export function pruneStaleTombstones(tombstones = {}, now = Date.now()) {
  const result = {};
  if (!tombstones || typeof tombstones !== "object") return result;

  for (const [id, rawTime] of Object.entries(tombstones)) {
    const time = Number(rawTime) || 0;
    if (time > 0 && now - time <= TOMBSTONE_RETENTION_MS) {
      result[id] = time;
    }
  }
  return result;
}

/**
 * Combine two tombstone dictionaries, keeping the latest timestamp per ID.
 */
export function mergeTombstones(
  localTombstones = {},
  incomingTombstones = {},
  now = Date.now(),
) {
  const merged = {};
  const allIds = new Set([
    ...Object.keys(localTombstones || {}),
    ...Object.keys(incomingTombstones || {}),
  ]);

  for (const id of allIds) {
    const localTime = Number(localTombstones?.[id]) || 0;
    const incomingTime = Number(incomingTombstones?.[id]) || 0;
    const maxTime = Math.max(localTime, incomingTime);
    if (maxTime > 0 && now - maxTime <= TOMBSTONE_RETENTION_MS) {
      merged[id] = maxTime;
    }
  }
  return merged;
}

function getCheckTimestamp(item) {
  if (typeof item.checkedAt === "number") return item.checkedAt;
  return Date.parse(item.completedAt) || 0;
}

function isCheckableItem(item) {
  const text = String(item?.text || "").trim();
  if (!text) return false;
  if (text === "---") return false;
  if (
    text.startsWith("## ") ||
    text.startsWith("→ ") ||
    text.startsWith("-> ")
  ) {
    return false;
  }
  return true;
}

/**
 * Reconcile a parent item's checked state with its 1-level subItems.
 * Whenever a checkable card has non-empty subItems, parent `checked` must equal
 * `subItems.every(s => s.done)` so merges and pasted checklists can never
 * produce a checked parent with open steps (or an open parent with all steps done).
 */
export function reconcileSubItemCheckState(item) {
  if (
    !item ||
    !Array.isArray(item.subItems) ||
    item.subItems.length === 0 ||
    !isCheckableItem(item)
  ) {
    return item;
  }

  const allDone = item.subItems.every((s) => Boolean(s?.done));
  const maxSubTime = item.subItems.reduce(
    (max, s) =>
      typeof s?.updatedAt === "number" && Number.isFinite(s.updatedAt)
        ? Math.max(max, s.updatedAt)
        : max,
    0,
  );
  const existingCheckTime = getCheckTimestamp(item);
  const effectiveCheckTime = Math.max(
    existingCheckTime,
    maxSubTime,
    getItemTimestamp(item),
  );

  if (allDone && !item.checked) {
    return {
      ...item,
      checked: true,
      completedAt:
        item.completedAt ||
        (effectiveCheckTime > 0
          ? new Date(effectiveCheckTime).toISOString()
          : new Date().toISOString()),
      checkedAt: effectiveCheckTime || Date.now(),
    };
  }
  if (!allDone && item.checked) {
    const next = {
      ...item,
      checked: false,
      checkedAt: effectiveCheckTime || Date.now(),
    };
    delete next.completedAt;
    return next;
  }
  return item;
}

function filterLiveSubItems(subs, parentTime, deletedSubItemIds) {
  if (!Array.isArray(subs) || subs.length === 0) return [];
  const tombstones = deletedSubItemIds || {};
  const kept = [];
  for (const s of subs) {
    if (!s?.id) continue;
    const deletedAt = tombstones[s.id] || 0;
    const subTime =
      typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt)
        ? s.updatedAt
        : parentTime;
    if (deletedAt > 0 && deletedAt >= subTime) continue;
    kept.push({ ...s });
  }
  return kept;
}

function mergeSubItems(
  localSubs,
  incomingSubs,
  localParentTime,
  incomingParentTime,
  deletedSubItemIds = {},
) {
  const liveLocal = filterLiveSubItems(
    localSubs,
    localParentTime,
    deletedSubItemIds,
  );
  const liveIncoming = filterLiveSubItems(
    incomingSubs,
    incomingParentTime,
    deletedSubItemIds,
  );

  const hasLocal = liveLocal.length > 0;
  const hasIncoming = liveIncoming.length > 0;
  if (!hasLocal && !hasIncoming) return undefined;
  if (!hasLocal) return liveIncoming;
  if (!hasIncoming) return liveLocal;

  // Deterministic order: anchor to whichever parent had the newer edit so
  // merge(A, B) and merge(B, A) always converge identically — including on
  // equal parent timestamps via a lexicographical tie-break over id sequences.
  let incomingWinsOrder = incomingParentTime > localParentTime;
  if (incomingParentTime === localParentTime) {
    const localKey = JSON.stringify(liveLocal.map((s) => s.id));
    const incomingKey = JSON.stringify(liveIncoming.map((s) => s.id));
    incomingWinsOrder = incomingKey > localKey;
  }
  const primary = incomingWinsOrder ? liveIncoming : liveLocal;
  const secondary = incomingWinsOrder ? liveLocal : liveIncoming;

  const localMap = new Map(liveLocal.map((s) => [s.id, s]));
  const incomingMap = new Map(liveIncoming.map((s) => [s.id, s]));
  const orderedIds = [];
  const seen = new Set();

  for (const s of primary) {
    if (s?.id && !seen.has(s.id)) {
      seen.add(s.id);
      orderedIds.push(s.id);
    }
  }
  for (const s of secondary) {
    if (s?.id && !seen.has(s.id)) {
      seen.add(s.id);
      orderedIds.push(s.id);
    }
  }

  const merged = [];
  for (const id of orderedIds) {
    const a = localMap.get(id);
    const b = incomingMap.get(id);
    if (a && b) {
      const aTime =
        typeof a.updatedAt === "number" ? a.updatedAt : localParentTime;
      const bTime =
        typeof b.updatedAt === "number" ? b.updatedAt : incomingParentTime;
      if (bTime > aTime) {
        merged.push({ ...b, updatedAt: bTime });
      } else if (aTime > bTime) {
        merged.push({ ...a, updatedAt: aTime });
      } else {
        // Exact tie: commutative resolution (done: true wins, lexicographically larger text wins)
        merged.push({
          id,
          text: a.text >= b.text ? a.text : b.text,
          done: Boolean(a.done || b.done),
          updatedAt: aTime,
        });
      }
    } else if (a) {
      merged.push({ ...a });
    } else if (b) {
      merged.push({ ...b });
    }
  }

  return merged.length > 0 ? merged : undefined;
}

/**
 * Merge two single items with matching IDs using field-level LWW.
 * Checking off an item does NOT overwrite independent text edits made on another screen.
 */
export function mergeSingleItem(localItem, incomingItem, now = Date.now()) {
  if (!localItem) return incomingItem;
  if (!incomingItem) return localItem;

  const localTime = getItemTimestamp(localItem);
  const incomingTime = getItemTimestamp(incomingItem);

  // Field 1: Text & Tags (newer text edit wins; exact ties resolve
  // deterministically by content so both merge orders agree).
  let text = localItem.text;
  let tags = localItem.tags;
  if (incomingTime > localTime) {
    text = incomingItem.text;
    tags = incomingItem.tags;
  } else if (incomingTime === localTime) {
    const localKey = `${localItem.text ?? ""}\u0000${JSON.stringify(localItem.tags || [])}`;
    const incomingKey = `${incomingItem.text ?? ""}\u0000${JSON.stringify(incomingItem.tags || [])}`;
    if (incomingKey > localKey) {
      text = incomingItem.text;
      tags = incomingItem.tags;
    }
  }

  // Field 2: Checked & CompletedAt (independent timestamp comparison).
  // checkedAt covers unchecks too; completedAt is the fallback for items
  // toggled by builds that predate it.
  const localCompletedTime = getCheckTimestamp(localItem);
  const incomingCompletedTime = getCheckTimestamp(incomingItem);

  let checked = localItem.checked;
  let completedAt = localItem.completedAt;

  if (incomingCompletedTime > localCompletedTime) {
    checked = incomingItem.checked;
    completedAt = incomingItem.completedAt;
  } else if (
    localCompletedTime > 0 &&
    incomingCompletedTime === localCompletedTime &&
    localItem.checked !== incomingItem.checked
  ) {
    // Two devices can stamp opposite states in the same millisecond. A tie
    // must converge in either merge order; the check wins, and a later
    // explicit uncheck gets a strictly newer checkedAt stamp.
    checked = Boolean(localItem.checked || incomingItem.checked);
    completedAt = checked
      ? localItem.checked
        ? localItem.completedAt
        : incomingItem.completedAt
      : undefined;
  } else if (localCompletedTime === 0 && incomingCompletedTime === 0) {
    // Neither has completedAt timestamp; follow higher updatedAt
    if (incomingTime > localTime) {
      checked = incomingItem.checked;
    }
  }

  const deletedSubItemIds = mergeTombstones(
    localItem.deletedSubItemIds,
    incomingItem.deletedSubItemIds,
    now,
  );

  const subItems = mergeSubItems(
    localItem.subItems,
    incomingItem.subItems,
    localTime,
    incomingTime,
    deletedSubItemIds,
  );

  const merged = {
    ...localItem,
    ...incomingItem,
    text,
    tags,
    checked,
    completedAt,
    checkedAt: Math.max(localCompletedTime, incomingCompletedTime) || undefined,
    updatedAt: Math.max(localTime, incomingTime),
  };

  if (subItems) {
    merged.subItems = subItems;
  } else {
    delete merged.subItems;
  }

  if (Object.keys(deletedSubItemIds).length > 0) {
    merged.deletedSubItemIds = deletedSubItemIds;
  } else {
    delete merged.deletedSubItemIds;
  }

  return reconcileSubItemCheckState(merged);
}

/**
 * Merge items within a list, suppressing any deleted items.
 */
export function mergeListItems(
  localItems = [],
  incomingItems = [],
  deletedItemIds = {},
) {
  const localMap = new Map(localItems.map((item) => [item.id, item]));
  const incomingMap = new Map(incomingItems.map((item) => [item.id, item]));
  const allItemIds = new Set([...localMap.keys(), ...incomingMap.keys()]);

  const resultItems = [];

  for (const itemId of allItemIds) {
    const local = localMap.get(itemId);
    const incoming = incomingMap.get(itemId);
    const deletedTime = deletedItemIds[itemId] || 0;

    const latestActiveTime = Math.max(
      local ? getItemTimestamp(local) : 0,
      incoming ? getItemTimestamp(incoming) : 0,
    );

    // If tombstone is newer than any active edit, the item stays deleted
    if (deletedTime > 0 && deletedTime >= latestActiveTime) {
      continue;
    }

    if (local && incoming) {
      resultItems.push(mergeSingleItem(local, incoming));
    } else if (local) {
      resultItems.push(local);
    } else if (incoming) {
      resultItems.push(incoming);
    }
  }

  // Order invariant: unchecked items first (in stable original order), then completed items
  const unchecked = resultItems.filter((i) => !i.checked);
  const completed = resultItems.filter((i) => i.checked);
  return [...unchecked, ...completed].map((item, index) => ({
    ...item,
    order: index,
  }));
}

/**
 * Merge two entire list collections with tombstones and cap enforcement.
 *
 * @param {object} params
 * @param {Array} params.localLists
 * @param {Array} params.incomingLists
 * @param {object} [params.localDeletedListIds]
 * @param {object} [params.incomingDeletedListIds]
 * @param {number} [params.maxLists]
 * @param {number} [params.now]
 * @returns {{ lists: Array, deletedListIds: object, overflowCount: number }}
 */
export function mergeCollections({
  localLists = [],
  incomingLists = [],
  localDeletedListIds = {},
  incomingDeletedListIds = {},
  maxLists = 12,
  now = Date.now(),
}) {
  const mergedDeletedListIds = mergeTombstones(
    localDeletedListIds,
    incomingDeletedListIds,
    now,
  );

  const localMap = new Map();
  for (const list of localLists) {
    if (!list?.id || list.id.startsWith("live_")) continue;
    localMap.set(list.id, list);
  }

  const incomingMap = new Map();
  for (const list of incomingLists) {
    if (!list?.id || list.id.startsWith("live_")) continue;
    incomingMap.set(list.id, list);
  }

  let hasLocalDifferences = false;

  // Check if local had deleted list tombstones newer than incoming
  for (const [id, localTime] of Object.entries(localDeletedListIds || {})) {
    if (localTime > (incomingDeletedListIds?.[id] || 0)) {
      hasLocalDifferences = true;
      break;
    }
  }

  const allListIds = new Set([...localMap.keys(), ...incomingMap.keys()]);
  const reconciledLists = [];

  for (const listId of allListIds) {
    const local = localMap.get(listId);
    const incoming = incomingMap.get(listId);
    const deletedTime = mergedDeletedListIds[listId] || 0;

    const latestListTime = Math.max(
      local ? getListTimestamp(local) : 0,
      incoming ? getListTimestamp(incoming) : 0,
    );

    // If list was deleted newer than its last update, it stays deleted
    if (deletedTime > 0 && deletedTime >= latestListTime) {
      continue;
    }

    if (local && incoming) {
      const localTime = getListTimestamp(local);
      const incomingTime = getListTimestamp(incoming);

      if (localTime > incomingTime) {
        hasLocalDifferences = true;
      }

      // Metadata (name, color) follows higher timestamp; exact tie resolves
      // deterministically so devices converge instead of ping-ponging.
      const metadataKey = (list) =>
        JSON.stringify([
          list.name ?? "",
          list.color ?? "",
          list.primaryColor ?? "",
          list.accentColor ?? "",
          list.glowColor ?? "",
        ]);
      const metadataSource =
        incomingTime > localTime
          ? incoming
          : incomingTime === localTime &&
              metadataKey(incoming) > metadataKey(local)
            ? incoming
            : local;

      // A list that survived (newer than its tombstone) clears that tombstone.
      if (mergedDeletedListIds[listId]) {
        delete mergedDeletedListIds[listId];
      }

      // Merge item tombstones
      const mergedDeletedItems = mergeTombstones(
        local.deletedItemIds,
        incoming.deletedItemIds,
        now,
      );

      // Check if local had newer item tombstones
      if (!hasLocalDifferences && local.deletedItemIds) {
        for (const [itemId, t] of Object.entries(local.deletedItemIds)) {
          if (t > (incoming.deletedItemIds?.[itemId] || 0)) {
            hasLocalDifferences = true;
            break;
          }
        }
      }

      const mergedItems = mergeListItems(
        local.items,
        incoming.items,
        mergedDeletedItems,
      );

      // A surviving (resurrected) item outranks its old tombstone: drop the
      // tombstone or it keeps killing older copies on third devices.
      for (const item of mergedItems) {
        if (mergedDeletedItems[item.id]) delete mergedDeletedItems[item.id];
      }

      // Check if local had items or edits newer than incoming
      if (!hasLocalDifferences && Array.isArray(local.items)) {
        const incomingItemMap = new Map(
          (incoming.items || []).map((i) => [i.id, i]),
        );
        for (const localItem of local.items) {
          const incItem = incomingItemMap.get(localItem.id);
          if (!incItem) {
            if (!mergedDeletedItems[localItem.id]) {
              hasLocalDifferences = true;
              break;
            }
          } else {
            const lTime = new Date(localItem.updatedAt || 0).getTime();
            const iTime = new Date(incItem.updatedAt || 0).getTime();
            if (lTime > iTime) {
              hasLocalDifferences = true;
              break;
            }
          }
        }
      }

      reconciledLists.push({
        ...local,
        ...metadataSource,
        items: mergedItems,
        deletedItemIds: mergedDeletedItems,
        updatedAt: new Date(Math.max(localTime, incomingTime)).toISOString(),
      });
    } else if (local) {
      hasLocalDifferences = true;
      if (mergedDeletedListIds[listId]) delete mergedDeletedListIds[listId];
      reconciledLists.push({
        ...local,
        deletedItemIds: pruneStaleTombstones(local.deletedItemIds, now),
      });
    } else if (incoming) {
      if (mergedDeletedListIds[listId]) delete mergedDeletedListIds[listId];
      reconciledLists.push({
        ...incoming,
        deletedItemIds: pruneStaleTombstones(incoming.deletedItemIds, now),
      });
    }
  }

  // Preserve local order preference, append new incoming lists
  const localIdOrder = localLists.map((l) => l.id);
  reconciledLists.sort((a, b) => {
    const idxA = localIdOrder.indexOf(a.id);
    const idxB = localIdOrder.indexOf(b.id);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return getListTimestamp(b) - getListTimestamp(a);
  });

  // Enforce tier list cap
  let overflowCount = 0;
  let finalLists = reconciledLists;
  if (reconciledLists.length > maxLists) {
    overflowCount = reconciledLists.length - maxLists;
    finalLists = reconciledLists.slice(0, maxLists);
  }

  return {
    lists: finalLists,
    deletedListIds: mergedDeletedListIds,
    overflowCount,
    hasLocalDifferences,
  };
}

/**
 * Sync bookkeeping for a whole-array item replacement. SingleList hands
 * listsStore.upsertList entire new item arrays (clear done, undo, tag edits,
 * resample), so that is the one door where this can't be skipped: an item
 * that vanished gets a tombstone, one that came back loses its tombstone and
 * outranks it, and one whose content changed gets fresh stamps so other
 * devices' merges know it is the newer copy.
 */
function itemFieldsEqual(prev, item) {
  if (prev === item) return true;
  const keys = new Set([...Object.keys(prev), ...Object.keys(item)]);
  for (const key of keys) {
    const a = prev[key];
    const b = item[key];
    if (a === b) continue;
    if (a == null && b == null) continue;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (JSON.stringify(a) !== JSON.stringify(b)) return false;
      continue;
    }
    if (
      a &&
      b &&
      typeof a === "object" &&
      typeof b === "object" &&
      JSON.stringify(a) === JSON.stringify(b)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

export function stampItemChanges(prevList, nextItems, now = Date.now()) {
  const prevById = new Map(prevList.items.map((item) => [item.id, item]));
  const deleted = { ...(prevList.deletedItemIds || {}) };

  const items = nextItems.map((item) => {
    const prev = prevById.get(item.id);
    prevById.delete(item.id);
    // Keep the previous object identity when nothing changed, so derived
    // render caches on remote snapshots don't miss on every item.
    let next = prev
      ? itemFieldsEqual(prev, item)
        ? prev
        : {
            ...prev,
            ...item,
            tags: item.tags,
            completedAt: item.completedAt,
          }
      : item;
    if (deleted[item.id]) {
      delete deleted[item.id];
      next = { ...next, updatedAt: now };
    }
    if (!prev) return next;
    if (
      prev.checked !== next.checked &&
      !((next.checkedAt || 0) > (prev.checkedAt || 0))
    ) {
      next = { ...next, checkedAt: now, updatedAt: now };
    }
    if (
      (prev.text !== next.text || String(prev.tags) !== String(next.tags)) &&
      !(getItemTimestamp(next) > getItemTimestamp(prev))
    ) {
      next = { ...next, updatedAt: now };
    }

    // Track sub-item edits, restores, and deletions so RESET-undo and
    // wholesale snapshot replacements propagate sub-item state cleanly.
    const prevSubs = Array.isArray(prev.subItems) ? prev.subItems : [];
    const nextSubs = Array.isArray(next.subItems) ? next.subItems : [];
    if (prevSubs.length > 0 || nextSubs.length > 0) {
      const prevSubById = new Map(prevSubs.map((s) => [s.id, s]));
      const subDeleted = {
        ...(prev.deletedSubItemIds || {}),
        ...(next.deletedSubItemIds || {}),
      };
      let subChanged = prevSubs.length !== nextSubs.length;
      let maxSubStamp = 0;

      const stampedSubs = nextSubs.map((sub, idx) => {
        const prevSub = prevSubById.get(sub.id);
        prevSubById.delete(sub.id);
        let out = { ...sub };

        if (subDeleted[sub.id]) {
          delete subDeleted[sub.id];
          out.updatedAt = now;
          subChanged = true;
        } else if (!prevSub) {
          if (
            typeof out.updatedAt !== "number" ||
            !Number.isFinite(out.updatedAt)
          ) {
            out.updatedAt = now;
          }
          subChanged = true;
        } else {
          if (prevSubs[idx]?.id !== sub.id) {
            subChanged = true;
          }
          const contentChanged =
            prevSub.text !== out.text ||
            Boolean(prevSub.done) !== Boolean(out.done);
          if (contentChanged) {
            subChanged = true;
            const prevSubTime =
              typeof prevSub.updatedAt === "number" ? prevSub.updatedAt : 0;
            const nextSubTime =
              typeof out.updatedAt === "number" ? out.updatedAt : 0;
            if (!(nextSubTime > prevSubTime)) {
              out.updatedAt = now;
            }
          }
        }

        if (typeof out.updatedAt === "number" && out.updatedAt > maxSubStamp) {
          maxSubStamp = out.updatedAt;
        }
        return out;
      });

      for (const removedSubId of prevSubById.keys()) {
        subDeleted[removedSubId] = now;
        subChanged = true;
      }

      const prunedSubDeleted = pruneStaleTombstones(subDeleted, now);
      if (subChanged) {
        next = {
          ...next,
          ...(stampedSubs.length > 0 ? { subItems: stampedSubs } : {}),
          updatedAt: Math.max(getItemTimestamp(next), maxSubStamp, now),
        };
        if (stampedSubs.length === 0) {
          delete next.subItems;
        }
      }
      if (Object.keys(prunedSubDeleted).length > 0) {
        next = { ...next, deletedSubItemIds: prunedSubDeleted };
      } else if (next.deletedSubItemIds) {
        next = { ...next };
        delete next.deletedSubItemIds;
      }
    }

    return next;
  });

  for (const id of prevById.keys()) deleted[id] = now;
  return { items, deletedItemIds: pruneStaleTombstones(deleted, now) };
}
