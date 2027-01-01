/**
 * PartyKit Client Service
 *
 * Handles WebSocket connections to PartyKit rooms for live collaboration.
 */

import PartySocket from "partysocket";
import { getContributorTokenSnapshot } from "$lib";
import { getOrCreateAvatar } from "./avatarService.js";
import { LIVE_MESSAGE_TYPES } from "./liveListProtocol.js";

const PARTYKIT_PLACEHOLDER_HOST = "ziplist.your-username.partykit.dev";

function getConfiguredPartyKitHost() {
  // Vite only exposes VITE_* to the browser; the host must be a build-time
  // VITE_PARTYKIT_HOST env var (the server-side create endpoint also reads
  // PARTYKIT_HOST/PUBLIC_PARTYKIT_HOST).
  const host = import.meta.env.VITE_PARTYKIT_HOST?.trim();
  if (!host || host === PARTYKIT_PLACEHOLDER_HOST) {
    return "";
  }
  return normalizePartyKitHost(host);
}

function normalizePartyKitHost(host) {
  return host.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function isLocalNetworkHost(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname.startsWith("192.168.") ||
    hostname.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
  );
}

/**
 * Get the PartyKit host based on environment
 * @returns {string} PartyKit host URL
 */
export function getPartyKitHost() {
  if (typeof window === "undefined") {
    return getConfiguredPartyKitHost();
  }

  // Development: match the current host so LAN devices can reach PartyKit too.
  if (import.meta.env.DEV && isLocalNetworkHost(window.location.hostname)) {
    return `${window.location.hostname}:1999`;
  }

  return getConfiguredPartyKitHost();
}

export function isLiveCollaborationAvailable() {
  return Boolean(getPartyKitHost());
}

function requirePartyKitHost() {
  const host = getPartyKitHost();
  if (!host) {
    throw new Error(
      "Live collaboration is not configured for this deployment yet.",
    );
  }
  return host;
}

/**
 * Create a live list room and get the room ID
 * @param {Object} listData - The list data to store
 * @param {string} [password] - Optional password for the room
 * @returns {Promise<{roomId: string, listId: string}>}
 */
export async function createLiveList(
  listData,
  password = null,
  roomId = null,
  lifespan = null,
) {
  requirePartyKitHost();

  const token = getContributorTokenSnapshot();
  const response = await fetch("/api/live/create", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ listData, password, roomId, lifespan }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Keep the status and code on the error. Without them every failure
    // arrives at the UI as an anonymous throw, so a permanent config fault
    // (bad PartyKit create secret) gets shown as "give it one more try" —
    // which is advice that can never work.
    const error = new Error(
      payload.error || `Failed to create live list: ${response.statusText}`,
    );
    error.status = response.status;
    error.code = payload.code || "";
    throw error;
  }

  return payload;
}

/**
 * Connect to a live list room
 * @param {string} roomId - The room ID to connect to
 * @param {Object} callbacks - Event callbacks
 * @param {Function} callbacks.onInit - Called when initial list data is received
 * @param {Function} callbacks.onUpdate - Called when list updates are received
 * @param {Function} callbacks.onPresence - Called when presence updates are received
 * @param {Function} callbacks.onConnect - Called when connected
 * @param {Function} callbacks.onDisconnect - Called when disconnected
 * @param {string} [password] - Optional password for password-protected rooms
 * @returns {PartySocket} The PartySocket connection
 */
export function connectToLiveList(roomId, callbacks = {}, password = null) {
  const avatar = getOrCreateAvatar();
  const host = requirePartyKitHost();

  const query = {
    avatar,
  };

  if (password) {
    query.pwd = password;
  }

  const socket = new PartySocket({
    host,
    room: roomId,
    query,
  });

  // Handle incoming messages
  socket.addEventListener("message", (event) => {
    try {
      const message = JSON.parse(event.data);

      switch (message.type) {
        case LIVE_MESSAGE_TYPES.INIT:
          callbacks.onInit?.(message.data);
          break;

        case LIVE_MESSAGE_TYPES.PRESENCE:
          callbacks.onPresence?.(message.data);
          break;

        case LIVE_MESSAGE_TYPES.LIST_UPDATE:
        case LIVE_MESSAGE_TYPES.TYPING_START:
        case LIVE_MESSAGE_TYPES.TYPING_STOP:
        case LIVE_MESSAGE_TYPES.DRAFT_UPDATE:
        case LIVE_MESSAGE_TYPES.DRAFT_CLEAR:
        case LIVE_MESSAGE_TYPES.ITEM_FOCUS:
        case LIVE_MESSAGE_TYPES.VOICE_ACTIVITY:
        case LIVE_MESSAGE_TYPES.HEART:
        case LIVE_MESSAGE_TYPES.ITEM_CHECKED:
          // NOTE: a new message type has to be added in THREE places or it
          // vanishes without an error anyone will notice — the protocol
          // normaliser (both ends validate with it), the worker's relay, and
          // this switch. Miss this one and the message arrives on the socket
          // and dies here as a console.warn.
          callbacks.onUpdate?.(message);
          break;

        default:
          console.warn("[PartyService] Unknown message type:", message.type);
      }
    } catch (error) {
      console.error("[PartyService] Failed to parse message:", error);
    }
  });

  // Handle connection events
  socket.addEventListener("open", () => {
    callbacks.onConnect?.();
  });

  socket.addEventListener("close", (event) => {
    callbacks.onDisconnect?.(event);
  });

  socket.addEventListener("error", (error) => {
    console.error("[PartyService] WebSocket error:", error);
    callbacks.onError?.(error);
  });

  return socket;
}

/**
 * Send a list update to the room
 * @param {PartySocket} socket - The PartySocket connection
 * @param {string} type - The message type
 * @param {any} data - The message data
 */
export function sendUpdate(socket, type, data) {
  if (socket.readyState !== PartySocket.OPEN) {
    console.warn("[PartyService] Cannot send update, socket not open");
    return false;
  }

  socket.send(
    JSON.stringify({
      type,
      data,
    }),
  );
  return true;
}

/**
 * Disconnect from a live list room
 * @param {PartySocket} socket - The PartySocket connection
 */
export function disconnectFromLiveList(socket) {
  if (socket) {
    socket.close();
  }
}

/**
 * Generate a shareable URL for a live list
 * @param {string} roomId - The room ID
 * @param {string} [password] - Optional password
 * @returns {string} Shareable URL
 */
/**
 * The short, SAYABLE link: /j/<four-words>. You can read it down the phone,
 * which a 36-character uuid can never be. Same room either way — the phrase
 * derives the id — so this is a nicer front door, not a second address.
 */
export function generatePhraseShareUrl(phrase, password = null) {
  if (typeof window === "undefined" || !phrase) return "";

  const baseUrl = `${window.location.origin}/j/${phrase}`;
  // Password lives in the fragment: it never reaches server logs or Referer
  // headers (and SvelteKit's /j route forwards it to /live in the fragment).
  return password ? `${baseUrl}#pwd=${encodeURIComponent(password)}` : baseUrl;
}

export function generateShareUrl(roomId, password = null) {
  if (typeof window === "undefined") return "";

  const baseUrl = `${window.location.origin}/live/${roomId}`;
  return password ? `${baseUrl}#pwd=${encodeURIComponent(password)}` : baseUrl;
}
