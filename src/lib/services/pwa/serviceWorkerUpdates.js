import { browser } from "$app/environment";

const UPDATE_CHECK_THROTTLE_MS = 5 * 60 * 1000;

/**
 * Nudge installed PWAs to notice new deploys: re-check the service worker on
 * tab visibility/online, and reload once when a replacement controller takes
 * over (but not on first install).
 */
export function initServiceWorkerUpdates() {
  if (
    !browser ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return;
  }

  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  let lastCheck = 0;
  const checkForUpdate = () => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    )
      return;
    const now = Date.now();
    if (now - lastCheck < UPDATE_CHECK_THROTTLE_MS) return;
    lastCheck = now;
    navigator.serviceWorker
      .getRegistration()
      .then((registration) => registration?.update?.())
      .catch(() => {});
  };

  document.addEventListener("visibilitychange", checkForUpdate);
  window.addEventListener("online", checkForUpdate);
  window.setTimeout(checkForUpdate, 3000);
}
