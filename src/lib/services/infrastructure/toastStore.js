import { writable } from "svelte/store";

const TOAST_TYPES = new Set(["info", "success", "warning", "error"]);
const DEFAULT_TOAST_MS = 2800;
const ERROR_TOAST_MS = 3800;
const ACTION_TOAST_MS = 4500;

export const activeToast = writable(null);
export const ctaToastHosts = writable(0);
export const dialogOpen = writable(false);

export function setDialogOpen(isOpen) {
  dialogOpen.set(Boolean(isOpen));
}

let toastSeq = 0;
let dismissTimer = null;
let lastMessage = "";
let lastTimestamp = 0;
let listenerBound = false;

function clearDismissTimer() {
  if (dismissTimer) {
    clearTimeout(dismissTimer);
    dismissTimer = null;
  }
}

export function dismissToast() {
  clearDismissTimer();
  activeToast.set(null);
}

export function showToast(detail) {
  const message = detail?.message?.trim() || "";
  if (!message) return null;

  const hasAction = Boolean(detail?.action?.label && detail?.action?.onClick);
  const now = Date.now();
  // Guard against double-dispatched identical events, while letting rapid taps
  // (like rolling Fate dice twice) replace the readout immediately.
  if (!hasAction && message === lastMessage && now - lastTimestamp < 350) {
    return null;
  }
  lastMessage = message;
  lastTimestamp = now;

  const id = ++toastSeq;
  const type = TOAST_TYPES.has(detail?.type) ? detail.type : "info";
  const requestedDuration = Number(detail?.duration);
  const duration =
    Number.isFinite(requestedDuration) && requestedDuration > 0
      ? Math.min(requestedDuration, 6000)
      : hasAction
        ? ACTION_TOAST_MS
        : type === "error"
          ? ERROR_TOAST_MS
          : DEFAULT_TOAST_MS;

  clearDismissTimer();

  const isDialogOpenNow =
    typeof document !== "undefined" &&
    Boolean(document.querySelector("dialog[open]"));
  dialogOpen.set(isDialogOpenNow);

  activeToast.set({
    id,
    message,
    type,
    action: hasAction ? detail.action : null,
  });

  dismissTimer = setTimeout(() => {
    dismissTimer = null;
    activeToast.update((current) => (current?.id === id ? null : current));
  }, duration);

  return id;
}

function handleToastEvent(event) {
  if (event?.detail) {
    showToast(event.detail);
  }
}

export function ensureToastListener() {
  if (listenerBound || typeof window === "undefined") return;
  listenerBound = true;
  window.addEventListener("ziplist:toast", handleToastEvent);
}

export function registerCtaToastHost() {
  ensureToastListener();
  ctaToastHosts.update((n) => n + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    ctaToastHosts.update((n) => Math.max(0, n - 1));
  };
}
