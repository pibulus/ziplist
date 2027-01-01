// ═══════════════════════════════════════════════════════════════════════════
// 📱 deviceSyncStore — Sovereign Device Sync Engine
// ═══════════════════════════════════════════════════════════════════════════
// Zero-knowledge end-to-end encrypted collection handoff and continuous sync
// across phones, tablets, and laptops.
//
// Key principles (aligned to TalkType canon):
// 1. The pass code IS the room & key secret (PBKDF2 + HKDF-SHA256).
// 2. Encryption keys never leave the device (derived locally in WebCrypto).
// 3. Continuous debounced 500ms snapshots avoid echo storms.
// 4. 30-day tombstones prevent zombie resurrection.
// 5. Cloudflare DO relay stores one sealed catch-up snapshot per room.

import { writable, get } from "svelte/store";
import { browser } from "$app/environment";
import PartySocket from "partysocket";
import { getPartyKitHost } from "./partyService.js";
import { deriveSyncRoom } from "./syncCrypto.js";
import { STORAGE_KEYS } from "$lib/constants";
import { listsStore, getMaxListCount } from "../lists/listsStore.js";
import { isContributor, setContributorStatus } from "$lib";
import { LIVE_MESSAGE_TYPES } from "./liveListProtocol.js";
import {
  readStoredSupporterCode,
  saveStoredSupporterCode,
  clearStoredSupporterCode,
  getVaultHash,
} from "../vaultHashStorage.js";
import {
  buildDeviceSyncUrl,
  extractPairingInput,
} from "./qrHandshakeService.js";

function toast(message, type = "success") {
  if (!browser) return;
  window.dispatchEvent(
    new CustomEvent("ziplist:toast", { detail: { message, type } }),
  );
}

function clearLegacyPrivatePhrase() {
  if (!browser) return;
  try {
    if (window.localStorage.getItem(STORAGE_KEYS.SYNC_PRIVATE_PHRASE)) {
      window.localStorage.removeItem(STORAGE_KEYS.SYNC_PRIVATE_PHRASE);
    }
  } catch {
    // Storage blocked
  }
}

function createDeviceSyncStore() {
  clearLegacyPrivatePhrase();
  const { subscribe, update } = writable({
    code: "",
    privatePhrase: "",
    vaultHash: "",
    status: "off", // "off" | "connecting" | "connected" | "disconnected" | "unavailable" | "mismatch" | "error"
    error: null,
    peerCount: 0,
    peers: 0,
    lastSyncAt: null,
    shareUrl: "",
    enabled: false,
    roomId: "",
  });

  let socket = null;
  let roomKey = null;
  let roomSecret = "";
  let isDeriving = false;
  let activeHost = "";
  let activeRoomId = "";
  let lastPeerCount = 0;
  let connectAttempt = 0;
  let debounceTimer = null;
  let isApplyingRemote = false;
  let listsUnsubscribe = null;
  let contributorUnsubscribe = null;
  let lifecycleBound = false;
  const CATCH_UP_GRACE_MS = 1500;
  let heardCatchUp = false;
  let catchUpTimer = null;

  function refreshStoreState() {
    clearLegacyPrivatePhrase();
    const code = readStoredSupporterCode();
    const enabled = Boolean(code && get(isContributor));
    const shareUrl = code ? buildDeviceSyncUrl({ code }) : "";

    update((s) => ({
      ...s,
      code,
      privatePhrase: "",
      enabled,
      shareUrl,
    }));

    if (code) {
      getVaultHash(code)
        .then((hash) => {
          update((s) => ({ ...s, vaultHash: hash }));
        })
        .catch(() => {});
    }

    return { code, privatePhrase: "", enabled, shareUrl };
  }

  function closeSocket() {
    if (catchUpTimer) clearTimeout(catchUpTimer);
    catchUpTimer = null;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    if (socket) {
      socket.close();
      socket = null;
    }
    roomKey = null;
    roomSecret = "";
    activeHost = "";
    activeRoomId = "";
    lastPeerCount = 0;
    isDeriving = false;
  }

  async function fetchRelayCatchUp(attempt) {
    if (!activeHost || !activeRoomId || !roomKey || heardCatchUp)
      return "skipped";
    try {
      const protocol =
        activeHost.startsWith("localhost") ||
        activeHost.startsWith("127.0.0.1") ||
        activeHost.startsWith("192.168.") ||
        activeHost.startsWith("10.")
          ? "http"
          : "https";
      const res = await fetch(
        `${protocol}://${activeHost}/parties/main/${encodeURIComponent(activeRoomId)}`,
        { cache: "no-store" },
      );
      if (attempt !== connectAttempt || heardCatchUp) return "skipped";
      // 404 from a sync room is a CONFIRMED empty room — the only state
      // allowed to trigger seeding. A 5xx/network error is not.
      if (res.status === 404) return "empty";
      if (!res.ok) return "error";
      const envelope = await res.json().catch(() => null);
      if (envelope && envelope.ct && envelope.iv) {
        await handleRemoteEnvelope(envelope);
        return "envelope";
      }
      return "error";
    } catch {
      // Relay catch-up is best-effort; WebSocket handles live sync.
      return "error";
    }
  }

  /**
   * Connect to the Cloudflare DO relay room derived from this device's pass code.
   */
  async function connect() {
    if (!browser) return;

    const code = readStoredSupporterCode();
    const isUnlocked = get(isContributor);

    if (!code || !isUnlocked) {
      disconnect();
      return;
    }

    const host = getPartyKitHost();
    if (!host) {
      update((s) => ({
        ...s,
        status: "unavailable",
        error: "Relay host not configured",
      }));
      return;
    }

    // The 4-word passkey is the sole room & encryption secret so every device
    // holding the same Passport always lands in the exact same sync room.
    clearLegacyPrivatePhrase();
    const secret = code;
    if (
      secret === roomSecret &&
      (isDeriving ||
        (socket &&
          (socket.readyState === PartySocket.OPEN ||
            socket.readyState === PartySocket.CONNECTING)))
    ) {
      return;
    }

    const attempt = ++connectAttempt;
    closeSocket();
    roomSecret = secret;
    isDeriving = true;
    update((s) => ({
      ...s,
      status: "connecting",
      error: null,
      roomId: "",
      peers: 0,
      peerCount: 0,
      enabled: true,
    }));

    let room;
    try {
      room = await deriveSyncRoom(secret, "zl_p");
    } catch (err) {
      console.warn("[DeviceSync] Could not derive sync room:", err);
      if (attempt === connectAttempt) {
        roomSecret = "";
        isDeriving = false;
        update((s) => ({
          ...s,
          status: "error",
          error: "Key derivation failed",
        }));
      }
      return;
    }

    if (attempt !== connectAttempt) return;

    isDeriving = false;
    roomKey = room.key;
    activeHost = host;
    activeRoomId = room.roomId;
    update((s) => ({
      ...s,
      roomId: room.roomId,
      shareUrl: buildDeviceSyncUrl({ code }),
    }));

    try {
      socket = new PartySocket({
        host,
        room: room.roomId,
        query: { avatar: "Device" },
      });

      socket.addEventListener("open", () => {
        if (attempt !== connectAttempt) return;
        update((s) => ({
          ...s,
          status: "connected",
          peers: Math.max(1, s.peers),
          peerCount: Math.max(1, s.peerCount),
          error: null,
        }));

        // Prompt presence count
        socket.send(JSON.stringify({ type: "hello" }));
        // Hear the room's catch-up first; if the WS catch-up didn't land yet,
        // pull via HTTP before deciding whether to seed the room with local lists.
        heardCatchUp = false;
        if (catchUpTimer) clearTimeout(catchUpTimer);
        let catchUpRetries = 0;
        const runCatchUp = async () => {
          catchUpTimer = null;
          if (attempt !== connectAttempt || heardCatchUp) return;
          const outcome = await fetchRelayCatchUp(attempt);
          if (attempt !== connectAttempt) return;
          if (outcome === "empty" && !heardCatchUp) {
            void pushLocalEnvelope({ allowEmpty: false });
          } else if (
            outcome === "error" &&
            !heardCatchUp &&
            catchUpRetries < 3
          ) {
            catchUpRetries += 1;
            catchUpTimer = setTimeout(runCatchUp, 3000);
          }
        };
        catchUpTimer = setTimeout(runCatchUp, CATCH_UP_GRACE_MS);
      });

      socket.addEventListener("message", async (event) => {
        if (attempt !== connectAttempt) return;
        try {
          const message = JSON.parse(event.data);
          if (
            (message.type === LIVE_MESSAGE_TYPES.PRESENCE ||
              message.type === "presence") &&
            (Array.isArray(message.data) ||
              typeof message.data?.count === "number")
          ) {
            const count = Array.isArray(message.data)
              ? message.data.length
              : Number(message.data?.count) || 1;
            const peerJoined = count > lastPeerCount && count > 1;
            lastPeerCount = count;
            update((s) => ({ ...s, peerCount: count, peers: count }));
            if (peerJoined) {
              // Another screen just arrived; ensure our real lists are offered
              // even if the relay DO was cold or restarted since we last edited.
              void pushLocalEnvelope({ allowEmpty: false });
            }
          } else if (
            message.type === LIVE_MESSAGE_TYPES.SYNC_ENVELOPE ||
            message.type === "sync_envelope" ||
            (message.ct && message.iv)
          ) {
            await handleRemoteEnvelope(message);
          }
        } catch (err) {
          console.error(
            "[DeviceSync] Failed to process incoming message:",
            err,
          );
        }
      });

      socket.addEventListener("close", () => {
        if (attempt !== connectAttempt) return;
        update((s) => ({
          ...s,
          status: "disconnected",
          peerCount: 0,
          peers: 0,
        }));
      });

      socket.addEventListener("error", (err) => {
        if (attempt !== connectAttempt) return;
        console.warn("[DeviceSync] Socket error:", err);
        update((s) => ({
          ...s,
          status: "error",
          error: "Connection lost. Reconnecting...",
        }));
      });

      bindListsStore();
    } catch (err) {
      console.error("[DeviceSync] Connection error:", err);
      if (attempt === connectAttempt) {
        update((s) => ({
          ...s,
          status: "error",
          error: err.message || "Failed to connect",
        }));
      }
    }
  }

  function disconnect() {
    connectAttempt += 1;
    roomSecret = "";
    closeSocket();
    update((s) => ({
      ...s,
      status: "off",
      roomId: "",
      peers: 0,
      peerCount: 0,
      enabled: false,
    }));
  }

  /**
   * Handle an incoming encrypted sync envelope from the relay.
   */
  async function handleRemoteEnvelope(envelope) {
    if (!roomKey) return;

    heardCatchUp = true;
    if (catchUpTimer) {
      clearTimeout(catchUpTimer);
      catchUpTimer = null;
    }

    try {
      const result = await listsStore.importCollectionBundle(
        envelope,
        roomKey,
        null,
        (apply) => {
          // Suppress only the store update made by the remote merge. The old
          // 100ms grace period also swallowed real taps made right after a
          // remote item arrived, leaving a check undone on the other device.
          isApplyingRemote = true;
          try {
            apply();
          } finally {
            isApplyingRemote = false;
          }
        },
      );
      if (result.ok) {
        update((s) => ({
          ...s,
          status: "connected",
          error: null,
          lastSyncAt: Date.now(),
        }));
        if (result.overflowCount > 0) {
          toast(
            `${result.overflowCount} more ${result.overflowCount === 1 ? "list" : "lists"} on the other device. This one keeps ${getMaxListCount()}.`,
          );
        }

        // If local device had items/lists/edits that the incoming snapshot lacked,
        // push the reconciled collection to update the relay catch-up snapshot.
        if (result.hasLocalDifferences) {
          schedulePush();
        }
      } else {
        console.warn(
          "[DeviceSync] Could not merge incoming bundle:",
          result.error,
        );
        if (envelope.sender) {
          update((s) => ({
            ...s,
            status: "mismatch",
            error: "Key mismatch. A fresh pairing link sorts it.",
          }));
        }
      }
    } catch (err) {
      console.error("[DeviceSync] Error merging remote envelope:", err);
      update((s) => ({ ...s, status: "connected" }));
    }
  }

  function schedulePush() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void pushLocalEnvelope();
    }, 500);
  }

  /**
   * Push current collection as an encrypted envelope to the relay.
   * When `allowEmpty` is false (initial catch-up seed / peer join), a fresh
   * browser with only the pristine starter list never overwrites the room.
   */
  async function pushLocalEnvelope({ allowEmpty = true } = {}) {
    if (!socket || socket.readyState !== PartySocket.OPEN) return;
    if (isApplyingRemote) {
      schedulePush();
      return;
    }

    if (!roomKey) return;

    try {
      if (!allowEmpty) {
        const plainBundle = await listsStore.exportCollectionBundle();
        const hasLists = (plainBundle?.lists?.length || 0) > 0;
        const hasTombstones =
          Object.keys(plainBundle?.deletedListIds || {}).length > 0;
        if (!hasLists && !hasTombstones) {
          return;
        }
      }

      const envelope = await listsStore.exportCollectionBundle(roomKey);
      if (envelope && socket?.readyState === PartySocket.OPEN) {
        socket.send(JSON.stringify(envelope));
        update((s) => ({ ...s, lastSyncAt: Date.now() }));
      }
    } catch (err) {
      console.error("[DeviceSync] Failed to push local envelope:", err);
    }
  }

  /**
   * Listen to local listsStore changes and debounced push (500ms).
   */
  function bindListsStore() {
    if (listsUnsubscribe) return;
    let initialSkip = true;

    listsUnsubscribe = listsStore.subscribe(() => {
      if (initialSkip) {
        initialSkip = false;
        return;
      }
      if (isApplyingRemote || !get({ subscribe }).enabled) return;
      schedulePush();
    });
  }

  function setPrivatePhrase() {
    clearLegacyPrivatePhrase();
    update((s) => ({
      ...s,
      privatePhrase: "",
      shareUrl: s.code ? buildDeviceSyncUrl({ code: s.code }) : "",
    }));
    return true;
  }

  function parsePairingLink(text) {
    return extractPairingInput(text);
  }

  async function applyPairing({ code, allowReplace = false }) {
    if (!code) return false;
    try {
      const res = await fetch("/api/contributor/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload.valid) {
        toast(
          payload.error ||
            "Could not link Passport. Try entering the 4-word passkey.",
          "warning",
        );
        return false;
      }
      const canonicalCode = payload.phrase || payload.code || code;
      // A link opened while this device already holds a different Passport
      // must not silently re-key the vault under someone else's phrase.
      // Deliberate Passport switches go through Settings/Passport UI.
      const storedCode = readStoredSupporterCode();
      if (storedCode && storedCode !== canonicalCode && !allowReplace) {
        toast(
          "That link would replace the Passport on this device. Open Passport settings to link it deliberately.",
          "warning",
        );
        return false;
      }
      const token = payload.token || null;
      clearLegacyPrivatePhrase();
      saveStoredSupporterCode(canonicalCode);
      setContributorStatus(true, token);
      refreshStoreState();
      await connect();
      toast("Devices linked");
      return true;
    } catch {
      toast("Link paused — check connection and try once more.", "warning");
      return false;
    }
  }

  /**
   * Cold boot from opened link or scanned QR.
   */
  function handleIncomingUrl() {
    if (!browser) return false;
    const pairing = parsePairingLink(window.location.href);
    if (!pairing || (!pairing.code && !pairing.phrase)) return false;

    // Clean address bar so code doesn't stay in browser history
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
    url.searchParams.delete("code");
    url.searchParams.delete("unlock");
    url.searchParams.delete("phrase");
    url.searchParams.delete("sync");
    url.searchParams.delete("k");
    hashParams.delete("code");
    hashParams.delete("unlock");
    hashParams.delete("phrase");
    hashParams.delete("sync");
    hashParams.delete("k");
    const nextHash = hashParams.toString();
    url.hash = nextHash ? `#${nextHash}` : "";
    window.history.replaceState(
      {},
      document.title,
      url.pathname + (url.search || "") + (url.hash || ""),
    );

    if (pairing.code) {
      void applyPairing(pairing);
    } else if (pairing.phrase) {
      setPrivatePhrase(pairing.phrase);
    }
    return true;
  }

  /**
   * Pair using a pasted link or typed pass code.
   */
  async function pairWithLink(text) {
    const pairing = parsePairingLink(text);
    if (!pairing || !pairing.code) return { ok: false };
    const ok = await applyPairing(pairing);
    return { ok };
  }

  function pairWithPhrase(phrase) {
    return setPrivatePhrase(phrase);
  }

  async function enableSync() {
    refreshStoreState();
    await connect();
  }

  function disableSync() {
    disconnect();
    if (listsUnsubscribe) {
      listsUnsubscribe();
      listsUnsubscribe = null;
    }
    clearStoredSupporterCode();
    if (browser) {
      localStorage.removeItem(STORAGE_KEYS.SYNC_PRIVATE_PHRASE);
    }
    refreshStoreState();
    toast("Sync off on this device");
  }

  let hashListenerBound = false;
  function onHashChange() {
    handleIncomingUrl();
  }

  function handleLifecycleWake() {
    if (!browser || !get(isContributor) || !readStoredSupporterCode()) return;
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return;
    }
    if (!socket || socket.readyState !== PartySocket.OPEN) {
      void connect();
      return;
    }
    // Pull any missed catch-up on wake (e.g. mobile Safari resuming from background)
    const attempt = connectAttempt;
    heardCatchUp = false;
    void fetchRelayCatchUp(attempt);
  }

  return {
    subscribe,
    connect,
    disconnect,
    enableSync,
    activatePassport: enableSync,
    disableSync,
    handleIncomingUrl,
    pairWithLink,
    pairWithPhrase,
    setPrivatePhrase,
    syncNow: () => pushLocalEnvelope(),
    init: () => {
      if (!browser) return false;
      refreshStoreState();

      const handled = handleIncomingUrl();
      if (!hashListenerBound) {
        window.addEventListener("hashchange", onHashChange);
        hashListenerBound = true;
      }
      if (!lifecycleBound) {
        document.addEventListener("visibilitychange", handleLifecycleWake);
        window.addEventListener("online", handleLifecycleWake);
        lifecycleBound = true;
      }

      if (contributorUnsubscribe) contributorUnsubscribe();
      contributorUnsubscribe = isContributor.subscribe((unlocked) => {
        if (unlocked) {
          void connect();
        } else {
          disconnect();
        }
      });
      return handled;
    },
  };
}

export const deviceSyncStore = createDeviceSyncStore();
