/**
 * Avatar Service
 *
 * Generates and persists random avatar names like "Misty Fox" or "Happy Frog"
 * for anonymous user identification in live collaboration. Names are editable
 * (visible only while sharing a list); faces come from DiceBear's thumbs collection,
 * generated offline as SVG data-URIs (no network, no CSP concerns) and seeded
 * by the name so the same name always wears the same face.
 */
import { writable } from "svelte/store";
import { readStoredSupporterCode } from "../vaultHashStorage.js";
import { parseFourWordPasskey } from "$lib/softstack-passport/identity.js";

const ADJECTIVES = [
  "Misty",
  "Happy",
  "Quiet",
  "Bright",
  "Swift",
  "Gentle",
  "Bold",
  "Calm",
  "Eager",
  "Mellow",
  "Clever",
  "Lucky",
  "Brave",
  "Kind",
  "Wise",
  "Jolly",
  "Noble",
  "Zesty",
];

const ANIMALS = [
  "Fox",
  "Frog",
  "Owl",
  "Deer",
  "Wolf",
  "Bear",
  "Lynx",
  "Hawk",
  "Otter",
  "Raven",
  "Seal",
  "Eagle",
  "Panda",
  "Tiger",
  "Koala",
  "Dove",
  "Swan",
  "Hare",
];

const STORAGE_KEY = "ziplist_user_avatar";
const CUSTOM_NAME_KEY = "ziplist_user_avatar_custom_v1";
// Six faces. Contrast decides the shade; SPACING decides how many.
//
// DiceBear "thumbs" draws white eyes and a white mouth on an opaque blob, so
// each colour is solved to sit at ~3.4:1 against white — bright enough to stay
// cute, dark enough to have a face.
//
// It started at ten and looked shouty. Three warm reds (rose, coral, hot pink)
// within 40° of each other, and two blues 18° apart, is a lot of near-misses
// competing in one row of dots. Cut rose, coral, teal and magenta; nothing is
// closer than 24° now and a room reads calm.
//
// The 45°-105° band (yellow through olive) is absent on purpose: green is
// perceptually bright, so darkening it enough for white features turns it to
// forest floor.
//
// This is ALSO the CSS background behind the image — the blob doesn't fill its
// circle, so a different background shows as a crescent at the rim. One colour
// for both keeps each dot reading as a single solid thing.
const AVATAR_COLORS = [
  "#e6579a", // hot pink
  "#d2721f", // tangerine
  "#179d82", // jade
  "#2191dc", // ocean
  "#6c85e9", // cornflower
  "#a970ea", // violet
];

/**
 * Get or create an avatar name for the current user
 * @returns {string} Avatar name like "Misty Fox"
 */
export function getOrCreateAvatar() {
  // localStorage can throw in privacy modes — never let that break a room
  // join; a fresh unpersisted name is fine.
  if (typeof window !== "undefined") {
    try {
      const passport = parseFourWordPasskey(readStoredSupporterCode());
      if (passport && localStorage.getItem(CUSTOM_NAME_KEY) !== "true") {
        localStorage.setItem(STORAGE_KEY, passport.name);
        return passport.name;
      }
      const existing = localStorage.getItem(STORAGE_KEY);
      if (existing) {
        return existing;
      }

      // Generate new avatar
      const avatar = generateAvatar();
      localStorage.setItem(STORAGE_KEY, avatar);
      return avatar;
    } catch {
      return generateAvatar();
    }
  }

  // Fallback for SSR
  return "Guest";
}

/** Adopt the Passport name unless a collaborator name was chosen explicitly. */
export function adoptPassportName(name) {
  if (!name || typeof window === "undefined") return;
  try {
    if (localStorage.getItem(CUSTOM_NAME_KEY) === "true") return;
    if (localStorage.getItem(STORAGE_KEY) === name) return;
    localStorage.setItem(STORAGE_KEY, name);
    window.dispatchEvent(
      new CustomEvent("ziplist-avatar-changed", { detail: { avatar: name } }),
    );
  } catch {
    // Anonymous collaboration stays usable without storage.
  }
}

/**
 * Generate a random avatar name
 * @returns {string} Random avatar name
 */
function generateAvatar() {
  const adjective = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
  return `${adjective} ${animal}`;
}

/**
 * Re-roll to a brand-new random avatar (the "click your face for a new
 * one" move). Faces are seeded by name, so a fresh generated name is a
 * fresh face — regenerates until it actually differs from the current one
 * so a click always visibly does something.
 * @param {string} [currentName]
 * @returns {string} the stored name
 */
export function rerollAvatar(currentName) {
  let next = generateAvatar();
  let guard = 0;
  while (next === currentName && guard < 5) {
    next = generateAvatar();
    guard += 1;
  }
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, next);
      localStorage.setItem(CUSTOM_NAME_KEY, "true");
      window.dispatchEvent(
        new CustomEvent("ziplist-avatar-changed", { detail: { avatar: next } }),
      );
    } catch {
      // privacy mode — the name just won't persist
    }
  }
  return next;
}

/**
 * Set a custom avatar name (the "call me Mum" move). Empty input falls
 * back to a fresh generated name.
 * @param {string} name
 * @returns {string} the stored name
 */
export function setAvatarName(name) {
  const trimmed = (name || "").trim().slice(0, 48);
  const finalName = trimmed || generateAvatar();
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, finalName);
      localStorage.setItem(CUSTOM_NAME_KEY, "true");
      window.dispatchEvent(
        new CustomEvent("ziplist-avatar-changed", {
          detail: { avatar: finalName },
        }),
      );
    } catch {
      // privacy mode — the name just won't persist
    }
  }
  return finalName;
}

const MAX_AVATAR_CACHE = 64;
const EMPTY_AVATAR_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'/%3E";
const avatarImageCache = new Map();

let dicebearLib = null;
let dicebearLoadPromise = null;

/**
 * Increments once DiceBear finishes lazy-loading so live avatar <img> tags
 * seamlessly upgrade from their coloured circle to the generated face.
 */
export const avatarLibraryVersion = writable(0);

export function ensureAvatarLibrary() {
  if (dicebearLib) return Promise.resolve(dicebearLib);
  if (!dicebearLoadPromise) {
    dicebearLoadPromise = Promise.all([
      import("@dicebear/core"),
      import("@dicebear/collection"),
    ])
      .then(([core, collection]) => {
        dicebearLib = {
          createAvatar: core.createAvatar,
          thumbs: collection.thumbs,
        };
        avatarLibraryVersion.update((n) => n + 1);
        return dicebearLib;
      })
      .catch((error) => {
        dicebearLoadPromise = null;
        console.warn("Avatar library load failed:", error);
        return null;
      });
  }
  return dicebearLoadPromise;
}

function cacheAvatarUri(seed, uri) {
  if (avatarImageCache.size >= MAX_AVATAR_CACHE) {
    const oldestKey = avatarImageCache.keys().next().value;
    if (oldestKey !== undefined) {
      avatarImageCache.delete(oldestKey);
    }
  }
  avatarImageCache.set(seed, uri);
}

/**
 * DiceBear thumbs face for an avatar name — offline SVG data-URI, cached.
 * Lazily loads DiceBear on first live-room render so solo users never pay its
 * bundle weight on cold start; returns a 1x1 transparent SVG placeholder until
 * the chunk resolves (the coloured circle behind it renders immediately).
 * @param {string} name - avatar name used as the deterministic seed
 * @returns {string} data:image/svg+xml URI
 */
export function getAvatarImage(name) {
  const seed = name || "Guest";
  if (avatarImageCache.has(seed)) {
    return avatarImageCache.get(seed);
  }
  if (!dicebearLib) {
    void ensureAvatarLibrary();
    return EMPTY_AVATAR_URI;
  }
  let uri = EMPTY_AVATAR_URI;
  try {
    uri = dicebearLib
      .createAvatar(dicebearLib.thumbs, {
        seed,
        radius: 50,
        scale: 92,
        backgroundType: ["solid"],
        backgroundColor: ["transparent"],
        // Without this, DiceBear picks from ITS defaults and the faces are
        // whatever the library felt like — the palette below never touched them.
        shapeColor: [getAvatarColor(seed).replace("#", "")],
      })
      .toDataUri();
    cacheAvatarUri(seed, uri);
  } catch (error) {
    console.warn("Avatar image generation failed:", error);
  }
  return uri;
}

/**
 * Get the current avatar without creating one
 * @returns {string | null} Current avatar or null
 */
export function getAvatar() {
  if (typeof window !== "undefined") {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }
  return null;
}

export function getAvatarColor(value) {
  const key = String(value || "Guest");
  let hash = 0;

  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) % 2147483647;
  }

  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}
