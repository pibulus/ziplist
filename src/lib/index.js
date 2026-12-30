// Centralized stores for application state management
import { derived, writable } from "svelte/store";
import { browser } from "$app/environment";
import { env as publicEnv } from "$env/dynamic/public";
import * as CONSTANTS from "./constants.js";
import { PRICING } from "./config/pricing.js";
import { healPoisonedPassportStorage } from "./services/vaultHashStorage.js";

if (browser) {
  healPoisonedPassportStorage();
}

// Initialize store with localStorage value if available
function createLocalStorageStore(key, initialValue) {
  // Create the writable store
  const store = writable(initialValue);

  // Initialize from localStorage if in browser context
  if (browser) {
    const storedValue = localStorage.getItem(key);
    if (storedValue) {
      store.set(storedValue);
    }
  }

  // Return a custom store that syncs with localStorage
  return {
    subscribe: store.subscribe,
    set: (value) => {
      if (browser) {
        localStorage.setItem(key, value);
      }
      store.set(value);
    },
    update: (fn) => {
      store.update((storeValue) => {
        const newValue = fn(storeValue);
        if (browser) {
          localStorage.setItem(key, newValue);
        }
        return newValue;
      });
    },
  };
}

// Create centralized store for theme/vibe management
export const theme = createLocalStorageStore(
  CONSTANTS.STORAGE_KEYS.THEME,
  CONSTANTS.DEFAULT_THEME,
);

// Migration safety: a user may have a theme saved from a retired roster
// (e.g. "chill", "zen", "nocturne", "neo", "dayglo", "manila" from before
// the 2026-07-20 curation down to The Desk Drawer's four). If the stored
// value isn't one of the current THEMES, fall back to DEFAULT_THEME and
// re-persist it so the store, localStorage, and the picker's active-tile
// state all agree. app.html's inline pre-hydration script does the same
// check for the bare data-theme attribute; this covers the Svelte store.
if (browser) {
  const validThemeIds = Object.values(CONSTANTS.THEMES);
  const storedTheme = localStorage.getItem(CONSTANTS.STORAGE_KEYS.THEME);
  if (storedTheme && !validThemeIds.includes(storedTheme)) {
    theme.set(CONSTANTS.DEFAULT_THEME);
  }
}

// Create centralized store for modal visibility
export const showSettingsModal = writable(false);

// Store for first visit tracking
export const hasSeenIntro = createLocalStorageStore(
  CONSTANTS.STORAGE_KEYS.FIRST_VISIT,
  "false",
);

// Store for a list-first working view that hides the mascot/title hero.
export const listFirstMode = createLocalStorageStore(
  CONSTANTS.STORAGE_KEYS.LIST_FIRST_MODE,
  "false",
);

export const contributor = createLocalStorageStore(
  CONSTANTS.STORAGE_KEYS.CONTRIBUTOR,
  "false",
);

export const contributorToken = createLocalStorageStore(
  CONSTANTS.STORAGE_KEYS.CONTRIBUTOR_TOKEN,
  "",
);

function isForcedContributorMode() {
  return publicEnv.PUBLIC_FORCE_CONTRIBUTOR_MODE === "true";
}

const CONTRIBUTOR_TERM_MS = PRICING.termDays * 24 * 60 * 60 * 1000;

// One-year pass (client-side localStorage — honest framing for a $29 yearly pass,
// not DRM). Missing stamp = legacy unlock, treated as still valid so we never lock
// out existing contributors.
function contributorExpiryOk() {
  if (!browser) return true;
  const raw = localStorage.getItem(CONSTANTS.STORAGE_KEYS.CONTRIBUTOR_EXPIRES);
  if (!raw) return true;
  const expires = Number(raw);
  return !Number.isFinite(expires) || Date.now() < expires;
}

export const isContributor = derived(contributor, ($contributor) => {
  if (isForcedContributorMode()) return true;
  return $contributor === "true" && contributorExpiryOk();
});

function decodeTokenPayload(payload) {
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  if (typeof atob === "function") {
    return atob(normalized);
  }
  return Buffer.from(normalized, "base64").toString("utf8");
}

function readTokenClaims(token) {
  if (typeof token !== "string") return null;
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    return JSON.parse(decodeTokenPayload(payload));
  } catch {
    return null;
  }
}

export function isLifetimeTokenClaims(claims) {
  return Boolean(claims?.lifetime === true || claims?.source === "voucher");
}

/**
 * Read the contributor passport term from a signed token. Only explicit
 * lifetime/voucher tokens are treated as lifetime; legacy tokens without `exp`
 * keep the standard annual client-side term.
 */
export function readContributorTerm(token = getContributorTokenSnapshot()) {
  const claims = readTokenClaims(token);
  if (!claims) return { expiry: null, isLifetime: false };
  if (isLifetimeTokenClaims(claims)) {
    return { expiry: null, isLifetime: true };
  }
  const hasValidExp =
    typeof claims.exp === "number" && Number.isFinite(claims.exp);
  return {
    expiry: hasValidExp ? new Date(claims.exp * 1000) : null,
    isLifetime: false,
  };
}

/**
 * Read earned SoftStack Passport Visa Stamps from the signed contributor token.
 * Prefers cosmetic cross-app `visaStamps` (from the Edge Stamp Ledger) while
 * keeping `stamps` strictly scoped to per-app entitlements.
 * Falls back to `["ziplist"]` when the holder is unlocked with a legacy token.
 */
export function readContributorStamps(token = getContributorTokenSnapshot()) {
  const claims = readTokenClaims(token);
  const rawList = Array.isArray(claims?.visaStamps)
    ? claims.visaStamps
    : Array.isArray(claims?.stamps)
      ? claims.stamps
      : [];
  const clean = rawList.filter((s) => typeof s === "string" && s.trim());
  if (clean.length > 0) return clean;
  return claims ? ["ziplist"] : [];
}

export function setContributorStatus(isUnlocked, token = null) {
  if (token) {
    contributorToken.set(token);
    if (browser) {
      const claims = readTokenClaims(token);
      if (isLifetimeTokenClaims(claims)) {
        localStorage.removeItem(CONSTANTS.STORAGE_KEYS.CONTRIBUTOR_EXPIRES);
      } else {
        const expiresAtMs =
          typeof claims?.exp === "number" && Number.isFinite(claims.exp)
            ? claims.exp * 1000
            : Date.now() + CONTRIBUTOR_TERM_MS;
        localStorage.setItem(
          CONSTANTS.STORAGE_KEYS.CONTRIBUTOR_EXPIRES,
          String(expiresAtMs),
        );
      }
    }
  } else if (!isUnlocked) {
    contributorToken.set("");
    if (browser) {
      localStorage.removeItem(CONSTANTS.STORAGE_KEYS.CONTRIBUTOR_EXPIRES);
    }
  }

  contributor.set(isUnlocked ? "true" : "false");
}

export function getContributorSnapshot() {
  if (isForcedContributorMode()) return true;
  if (!browser) return false;

  const hasUnlock =
    localStorage.getItem(CONSTANTS.STORAGE_KEYS.CONTRIBUTOR) === "true" ||
    Boolean(localStorage.getItem(CONSTANTS.STORAGE_KEYS.CONTRIBUTOR_TOKEN));
  return hasUnlock && contributorExpiryOk();
}

export function getContributorTokenSnapshot() {
  if (!browser) return "";
  return localStorage.getItem(CONSTANTS.STORAGE_KEYS.CONTRIBUTOR_TOKEN) || "";
}

// Export all constants for use throughout the app
export { CONSTANTS };

// Helper function to apply theme across app components
export function applyTheme(vibeId) {
  // Update the store (which also updates localStorage)
  theme.set(vibeId);

  if (browser) {
    // Apply theme to document root — CSS variables handle the rest
    document.documentElement.setAttribute("data-theme", vibeId);
  }
}
