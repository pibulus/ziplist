import assert from "node:assert/strict";
import {
  mergeCollections,
  mergeSingleItem,
  mergeTombstones,
  stampItemChanges,
} from "../src/lib/services/lists/listMergeService.js";
import {
  createLiveRoomMetadata,
  sanitizeLiveListData,
  touchLiveRoomMetadata,
} from "../src/lib/services/realtime/liveListProtocol.js";

console.log("▶ Testing listMergeService LWW-Element-Set merge engine...");

// Test 1: Non-conflicting additions on two devices
{
  const deviceA = {
    localLists: [
      {
        id: "l1",
        name: "Groceries",
        updatedAt: 1000,
        items: [
          { id: "i1", text: "Oat Milk", checked: false, updatedAt: 1000 },
        ],
      },
    ],
  };

  const deviceB = {
    incomingLists: [
      {
        id: "l1",
        name: "Groceries",
        updatedAt: 1100,
        items: [{ id: "i2", text: "Apples", checked: false, updatedAt: 1100 }],
      },
    ],
  };

  const result = mergeCollections({ ...deviceA, ...deviceB });
  assert.equal(result.lists.length, 1);
  const items = result.lists[0].items;
  assert.equal(items.length, 2, "Both items must be merged into the list");
  assert.ok(items.some((i) => i.id === "i1" && i.text === "Oat Milk"));
  assert.ok(items.some((i) => i.id === "i2" && i.text === "Apples"));
  console.log("  ✓ Non-conflicting item additions merged cleanly");
}

// Test 2: Field-level LWW (Independent text edit vs checked status)
{
  // Device B checks item off at t=2100 while keeping old text
  const itemB = {
    id: "i1",
    text: "Oat Milk",
    checked: true,
    completedAt: new Date(2100).toISOString(),
    updatedAt: 2100,
  };

  // Test when text was edited at 2500 and checked at 2100:
  const itemAEditedLater = {
    id: "i1",
    text: "Oat Milk (Barista Edition)",
    checked: false,
    completedAt: null,
    updatedAt: 2500,
  };
  const merged2 = mergeSingleItem(itemAEditedLater, itemB);
  assert.equal(
    merged2.text,
    "Oat Milk (Barista Edition)",
    "Newer text edit must win",
  );
  assert.equal(merged2.checked, true, "Checked status must be preserved");
  console.log(
    "  ✓ Field-level LWW preserves checkmark without wiping text edit",
  );
}

// Equal timestamps from concurrent edits must not turn a check into an uncheck.
{
  const ticked = {
    id: "milk",
    text: "Milk",
    checked: true,
    checkedAt: 2100,
    completedAt: new Date(2100).toISOString(),
    updatedAt: 2100,
  };
  const staleUnchecked = {
    id: "milk",
    text: "Milk",
    checked: false,
    checkedAt: 2100,
    updatedAt: 2300,
  };
  assert.equal(mergeSingleItem(ticked, staleUnchecked).checked, true);
  assert.equal(mergeSingleItem(staleUnchecked, ticked).checked, true);
  console.log(
    "  ✓ Equal check timestamps converge after concurrent list edits",
  );
}

// Test 3: The Zombie Item Prevention (Tombstones suppress deleted items)
{
  const now = 5000;
  // Device A deleted item i1 at t=3000
  const deviceA = {
    localLists: [
      {
        id: "l1",
        name: "Groceries",
        updatedAt: 3000,
        items: [],
        deletedItemIds: { i1: 3000 },
      },
    ],
  };

  // Device B was offline, still has item i1 with updatedAt=2000
  const deviceB = {
    incomingLists: [
      {
        id: "l1",
        name: "Groceries",
        updatedAt: 2000,
        items: [
          { id: "i1", text: "Oat Milk", checked: false, updatedAt: 2000 },
        ],
        deletedItemIds: {},
      },
    ],
  };

  const result = mergeCollections({ ...deviceA, ...deviceB, now });
  assert.equal(
    result.lists[0].items.length,
    0,
    "Deleted item must NOT resurrect as a zombie!",
  );
  assert.equal(
    result.lists[0].deletedItemIds.i1,
    3000,
    "Tombstone must be preserved",
  );
  console.log("  ✓ Tombstone suppresses zombie-item resurrection");
}

// Test 4: List Deletion Tombstone
{
  const now = 5000;
  // Device A deleted list l2 at t=4000
  const deviceA = {
    localLists: [{ id: "l1", name: "Groceries", updatedAt: 1000, items: [] }],
    localDeletedListIds: { l2: 4000 },
  };

  // Device B still has list l2 (updatedAt=3000)
  const deviceB = {
    incomingLists: [
      { id: "l1", name: "Groceries", updatedAt: 1000, items: [] },
      { id: "l2", name: "Old Secret List", updatedAt: 3000, items: [] },
    ],
    incomingDeletedListIds: {},
  };

  const result = mergeCollections({ ...deviceA, ...deviceB, now });
  assert.equal(result.lists.length, 1, "Deleted list must NOT be resurrected");
  assert.equal(result.lists[0].id, "l1");
  assert.equal(
    result.deletedListIds.l2,
    4000,
    "List tombstone must be preserved",
  );
  console.log(
    "  ✓ List deletion tombstone suppresses zombie-list resurrection",
  );
}

// Test 5: 30-Day Tombstone Pruning
{
  const now = 1727856000000;
  const freshTombstone = now - 5 * 86400 * 1000; // 5 days old
  const expiredTombstone = now - 35 * 86400 * 1000; // 35 days old

  const merged = mergeTombstones(
    { fresh: freshTombstone },
    { expired: expiredTombstone },
    now,
  );

  assert.equal(merged.fresh, freshTombstone, "Fresh tombstone must be kept");
  assert.equal(
    merged.expired,
    undefined,
    "Expired tombstone (>30d) must be pruned",
  );
  console.log("  ✓ Tombstones older than 30 days are cleanly pruned");
}

// Test 6: Commutative Convergence (merge(A, B) === merge(B, A))
{
  const listA = {
    localLists: [
      {
        id: "l1",
        name: "Groceries",
        updatedAt: 1000,
        items: [
          { id: "i1", text: "Oat Milk", checked: false, updatedAt: 1000 },
        ],
        deletedItemIds: { iOld: 500 },
      },
    ],
    localDeletedListIds: { lDead: 800 },
  };

  const listB = {
    incomingLists: [
      {
        id: "l1",
        name: "Groceries",
        updatedAt: 1200,
        items: [
          {
            id: "i2",
            text: "Bananas",
            checked: true,
            completedAt: new Date(1200).toISOString(),
            updatedAt: 1200,
          },
        ],
        deletedItemIds: {},
      },
      {
        id: "l2",
        name: "Chores",
        updatedAt: 900,
        items: [],
      },
    ],
    incomingDeletedListIds: {},
  };

  const res1 = mergeCollections({ ...listA, ...listB, now: 2000 });
  const res2 = mergeCollections({
    localLists: listB.incomingLists,
    incomingLists: listA.localLists,
    localDeletedListIds: listB.incomingDeletedListIds,
    incomingDeletedListIds: listA.localDeletedListIds,
    now: 2000,
  });

  assert.equal(res1.lists.length, res2.lists.length);
  assert.equal(res1.lists[0].items.length, res2.lists[0].items.length);
  assert.deepEqual(res1.deletedListIds, res2.deletedListIds);
  console.log(
    "  ✓ Commutative convergence verified: order of merging does not matter",
  );
}

// Test: An uncheck on one device beats an older tick on the other. toggleItem
// clears completedAt on uncheck, so only checkedAt carries the time.
{
  const ticked = {
    id: "i1",
    text: "Oat Milk",
    checked: true,
    completedAt: new Date(3000).toISOString(),
    checkedAt: 3000,
    updatedAt: 3000,
  };
  const unticked = {
    id: "i1",
    text: "Oat Milk",
    checked: false,
    completedAt: undefined,
    checkedAt: 4000,
    updatedAt: 4000,
  };
  assert.equal(mergeSingleItem(ticked, unticked).checked, false);
  assert.equal(mergeSingleItem(unticked, ticked).checked, false);
  assert.equal(mergeSingleItem(ticked, unticked).checkedAt, 4000);
  console.log("  ✓ Newer uncheck wins in both merge directions");
}

// Test: whole-array replacements (SingleList → upsertList) keep sync honest.
// Each case merges against the OTHER device's untouched copy, because that
// is where a missing stamp turns into a zombie or a reverted edit.
{
  const ticked = (id, text, t) => ({
    id,
    text,
    checked: true,
    completedAt: new Date(t).toISOString(),
    checkedAt: t,
    updatedAt: t,
  });
  const before = {
    id: "l1",
    updatedAt: 1000,
    items: [
      { id: "a", text: "Oat milk", checked: false, updatedAt: 1000 },
      ticked("b", "Bread", 1000),
    ],
    deletedItemIds: {},
  };
  const otherDevice = structuredClone(before);
  const mergeWithOther = (list) =>
    mergeCollections({
      localLists: [{ ...list, updatedAt: 9000 }],
      incomingLists: [otherDevice],
      now: 9000,
    }).lists[0].items;

  // Clear done: Bread vanishes, so it must leave a tombstone behind.
  const cleared = stampItemChanges(before, [before.items[0]], 5000);
  assert.equal(cleared.deletedItemIds.b, 5000);
  assert.deepEqual(
    mergeWithOther({ ...before, ...cleared }).map((i) => i.id),
    ["a"],
    "Cleared item must not come back from the other device",
  );

  // Undo: Bread returns and must outrank its own tombstone, even after the
  // other device has already seen that tombstone.
  const afterClear = { ...before, ...cleared };
  const undone = stampItemChanges(afterClear, before.items, 6000);
  assert.equal(undone.deletedItemIds.b, undefined);
  const undoneMerged = mergeCollections({
    localLists: [{ ...before, ...undone, updatedAt: 9000 }],
    incomingLists: [{ ...otherDevice, deletedItemIds: { b: 5000 } }],
    now: 9000,
  }).lists[0].items;
  assert.ok(
    undoneMerged.some((i) => i.id === "b"),
    "Undo must survive sync",
  );

  // Uncheck all: no completedAt left, so checkedAt has to carry the time.
  const unchecked = stampItemChanges(
    before,
    before.items.map((i) => ({ ...i, checked: false, completedAt: undefined })),
    7000,
  );
  assert.equal(unchecked.items[1].checkedAt, 7000);
  assert.equal(
    mergeWithOther({ ...before, ...unchecked }).find((i) => i.id === "b")
      .checked,
    false,
  );

  // Undoing the uncheck restores an OLDER checkedAt — still a new decision.
  const afterUncheck = { ...before, ...unchecked };
  const recheck = stampItemChanges(afterUncheck, before.items, 8000);
  assert.equal(recheck.items[1].checkedAt, 8000);

  // Tag/text edits through upsertList get a fresh updatedAt.
  const retagged = stampItemChanges(
    before,
    [{ ...before.items[0], text: "Oat milk #dairy", tags: ["dairy"] }],
    7500,
  );
  assert.equal(retagged.items[0].updatedAt, 7500);
  assert.equal(
    mergeWithOther({ ...before, ...retagged }).find((i) => i.id === "a").text,
    "Oat milk #dairy",
  );
  console.log("  ✓ upsertList bookkeeping: clear, undo, uncheck, retag sync");
}

// Test: Live-room protocol round-trip + stampItemChanges preserves item timestamps
// so an older offline device snapshot never resurrects a zombie checkmark.
{
  const prevLocal = {
    id: "live-l1",
    name: "Market",
    updatedAt: 5000,
    items: [
      {
        id: "milk",
        text: "Oat milk",
        checked: false,
        addedAt: 1000,
        checkedAt: 5000,
        updatedAt: 5000,
      },
    ],
    deletedItemIds: {},
  };

  // Peer sends a live-room snapshot where another item arrived at t=6000.
  const sanitizedWire = sanitizeLiveListData({
    ...prevLocal,
    updatedAt: 6000,
    items: [
      ...prevLocal.items,
      {
        id: "eggs",
        text: "Free-range eggs",
        checked: false,
        addedAt: 6000,
        updatedAt: 6000,
      },
    ],
  });

  assert.equal(sanitizedWire.items[0].checkedAt, 5000);
  assert.equal(sanitizedWire.items[0].updatedAt, 5000);
  assert.equal(sanitizedWire.items[0].addedAt, 1000);

  const stamped = stampItemChanges(prevLocal, sanitizedWire.items, 6000);
  assert.equal(stamped.items[0].checkedAt, 5000);
  assert.equal(stamped.items[0].updatedAt, 5000);
  assert.equal(stamped.items[0].addedAt, 1000);

  // Now merge with an offline phone that still had Oat milk checked at t=3000:
  const offlinePhone = {
    id: "live-l1",
    name: "Market",
    updatedAt: 3000,
    items: [
      {
        id: "milk",
        text: "Oat milk",
        checked: true,
        completedAt: new Date(3000).toISOString(),
        checkedAt: 3000,
        updatedAt: 3000,
      },
    ],
    deletedItemIds: {},
  };

  const merged = mergeCollections({
    localLists: [{ ...prevLocal, ...stamped, updatedAt: 6000 }],
    incomingLists: [offlinePhone],
    now: 7000,
  }).lists[0];

  const mergedMilk = merged.items.find((i) => i.id === "milk");
  assert.equal(
    mergedMilk.checked,
    false,
    "Live-room round-trip must preserve checkedAt so stale offline ticks never resurrect",
  );
  console.log(
    "  ✓ Live-room sanitizeLiveListData + stampItemChanges preserves timestamps (no zombie ticks)",
  );
}

// Test: 1-level subItems survive live-room sanitization and merge commutatively across devices
{
  const deviceA = {
    id: "p1",
    text: "Immich cleanup",
    checked: false,
    updatedAt: 5000,
    subItems: [
      { id: "s1", text: "Back up drive", done: true, updatedAt: 5000 },
      { id: "s2", text: "Run dedupe", done: false, updatedAt: 1000 },
    ],
  };
  const deviceB = {
    id: "p1",
    text: "Immich cleanup",
    checked: false,
    updatedAt: 5100,
    subItems: [
      { id: "s1", text: "Back up drive", done: false, updatedAt: 1000 },
      { id: "s2", text: "Run dedupe", done: true, updatedAt: 5100 },
      { id: "s3", text: "Sort albums", done: false, updatedAt: 5100 },
    ],
  };

  const ab = mergeSingleItem(deviceA, deviceB);
  const ba = mergeSingleItem(deviceB, deviceA);
  assert.deepEqual(ab.subItems, ba.subItems, "subItems merge must be commutative");
  assert.equal(ab.subItems.find((s) => s.id === "s1").done, true);
  assert.equal(ab.subItems.find((s) => s.id === "s2").done, true);
  assert.equal(ab.subItems.find((s) => s.id === "s3").text, "Sort albums");

  const sanitized = sanitizeLiveListData({
    id: "live-sub",
    name: "Studio",
    items: [
      {
        ...ab,
        subItems: [
          ...ab.subItems,
          // Nested subItems inside a sub-item must be stripped (strictly 1 level)
          { id: "s4", text: "Verify", done: false, subItems: [{ id: "bad", text: "nope", done: false }] },
        ],
      },
    ],
  });
  assert.equal(sanitized.items[0].subItems.length, 4);
  assert.equal(sanitized.items[0].subItems[3].subItems, undefined);
  console.log(
    "  ✓ 1-level subItems merge commutatively and survive live-room sanitization",
  );
}

// Test (C1 + H2 + H3 + L2): Sub-item deletion tombstones, RESET-undo stamping,
// parent/sub checked reconciliation, and equal-timestamp commutativity.
{
  // C1: Deleted sub-item stays deleted across Device Sync (no zombie resurrection)
  const devA = {
    id: "p1",
    text: "Trip",
    checked: false,
    updatedAt: 2000,
    subItems: [{ id: "s2", text: "Passport", done: false, updatedAt: 1000 }],
    deletedSubItemIds: { s1: 2000 },
  };
  const devB = {
    id: "p1",
    text: "Trip",
    checked: false,
    updatedAt: 1000,
    subItems: [
      { id: "s1", text: "Old charger", done: false, updatedAt: 1000 },
      { id: "s2", text: "Passport", done: false, updatedAt: 1000 },
    ],
  };
  const mergedAB = mergeSingleItem(devA, devB, 2500);
  const mergedBA = mergeSingleItem(devB, devA, 2500);
  assert.deepEqual(mergedAB.subItems.map((s) => s.id), ["s2"]);
  assert.deepEqual(mergedBA.subItems.map((s) => s.id), ["s2"]);

  // Deleting ALL sub-items stays empty across sync
  const devAAllGone = {
    id: "p1",
    text: "Trip",
    checked: false,
    updatedAt: 3000,
    deletedSubItemIds: { s1: 3000, s2: 3000 },
  };
  assert.equal(mergeSingleItem(devAAllGone, devB, 3500).subItems, undefined);
  assert.equal(mergeSingleItem(devB, devAAllGone, 3500).subItems, undefined);

  // H2: stampItemChanges stamps sub-item changes & records deletedSubItemIds
  const prevList = {
    id: "l1",
    items: [
      {
        id: "p1",
        text: "Trip",
        checked: false,
        updatedAt: 2000,
        subItems: [
          { id: "s1", text: "Cable", done: false, updatedAt: 2000 },
          { id: "s2", text: "Adapter", done: false, updatedAt: 2000 },
        ],
      },
    ],
    deletedItemIds: {},
  };
  // Simulate RESET-undo restoring s1=done@1000 and removing s2
  const stamped = stampItemChanges(
    prevList,
    [
      {
        id: "p1",
        text: "Trip",
        checked: true,
        updatedAt: 1000,
        subItems: [{ id: "s1", text: "Cable", done: true, updatedAt: 1000 }],
      },
    ],
    4000,
  );
  assert.equal(stamped.items[0].subItems[0].updatedAt, 4000);
  assert.equal(stamped.items[0].deletedSubItemIds.s2, 4000);

  // H3: Parent checked always reconciles with subItems.every(done)
  const parentCheckedA = {
    id: "p1",
    text: "Trip",
    checked: true,
    checkedAt: 2000,
    completedAt: new Date(2000).toISOString(),
    updatedAt: 2000,
    subItems: [
      { id: "s1", text: "Cable", done: true, updatedAt: 1000 },
      { id: "s2", text: "Adapter", done: true, updatedAt: 2000 },
    ],
  };
  const subUncheckedB = {
    id: "p1",
    text: "Trip",
    checked: false,
    checkedAt: 1000,
    updatedAt: 3000,
    subItems: [
      { id: "s1", text: "Cable", done: false, updatedAt: 3000 },
      { id: "s2", text: "Adapter", done: true, updatedAt: 1000 },
    ],
  };
  const reconciledAB = mergeSingleItem(parentCheckedA, subUncheckedB, 3500);
  const reconciledBA = mergeSingleItem(subUncheckedB, parentCheckedA, 3500);
  assert.equal(reconciledAB.checked, false);
  assert.equal(reconciledBA.checked, false);

  // L2: Equal parent timestamps still converge to identical sub-item order
  const tieA = {
    id: "p1",
    text: "Tie",
    checked: false,
    updatedAt: 1000,
    subItems: [
      { id: "s1", text: "One", done: false, updatedAt: 1000 },
      { id: "sA", text: "Alpha", done: false, updatedAt: 1000 },
    ],
  };
  const tieB = {
    id: "p1",
    text: "Tie",
    checked: false,
    updatedAt: 1000,
    subItems: [
      { id: "s1", text: "One", done: false, updatedAt: 1000 },
      { id: "sB", text: "Beta", done: false, updatedAt: 1000 },
    ],
  };
  assert.deepEqual(
    mergeSingleItem(tieA, tieB).subItems.map((s) => s.id),
    mergeSingleItem(tieB, tieA).subItems.map((s) => s.id),
    "equal-timestamp sub-item order must be commutative",
  );

  // H1: touchLiveRoomMetadata preserves explicit 24h expiresAt instead of overwriting to 7d
  const twentyFourHours = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const created24h = createLiveRoomMetadata({
    tier: "free",
    expiresAt: twentyFourHours,
  });
  const touched24h = touchLiveRoomMetadata(created24h);
  assert.equal(
    touched24h.expiresAt,
    created24h.expiresAt,
    "touchLiveRoomMetadata must preserve explicit 24h room expiry",
  );

  // deletedSubItemIds + deletedItemIds survive live-room sanitization
  const liveSanitized = sanitizeLiveListData({
    id: "l1",
    name: "Trip",
    deletedItemIds: { old1: 1234 },
    items: [devA],
  });
  assert.deepEqual(liveSanitized.deletedItemIds, { old1: 1234 });
  assert.deepEqual(liveSanitized.items[0].deletedSubItemIds, { s1: 2000 });

  console.log(
    "  ✓ Audit regressions (C1/H1/H2/H3/L2): sub-tombstones, stamping, checked reconciliation, tie order, 24h TTL",
  );
}

console.log("✅ All listMergeService tests passed successfully!");
