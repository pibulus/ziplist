// ===================================================================
// contributorPass — auto-hydrate legacy ZipList Passports onto v2
// ===================================================================
// Browsers unlocked before SoftStack Passport v2 (holding a legacy ZL-/SS-
// display code, a CONTRIBUTOR_LICENSE_SECRET JWT, a manual unlock word, or a
// token-only session without a stored 4-word passkey) upgrade in place on load
// or modal open so the 3D Passport v2 card renders immediately.

import { browser } from "$app/environment";
import {
  getContributorSnapshot,
  getContributorTokenSnapshot,
  setContributorStatus,
} from "$lib";
import { parseFourWordPasskey } from "$lib/softstack-passport/identity.js";
import {
  readStoredSupporterCode,
  saveStoredSupporterCode,
} from "./vaultHashStorage.js";

let hydrationInFlight = null;

function looksLikeJwt(token) {
  return typeof token === "string" && token.split(".").length === 3;
}

/**
 * Deduplicated upgrade/hydration for browsers unlocked without a stored
 * 4-word passkey.
 *
 * @returns {Promise<{ status: 'ready' | 'invalid' | 'offline' | 'noop', moved: boolean, error?: string }>}
 */
export async function hydrateContributorPassport() {
  if (!browser) return { status: "noop", moved: false };
  if (hydrationInFlight) return hydrationInFlight;

  const storedCode = readStoredSupporterCode();
  const existingPhrase = parseFourWordPasskey(storedCode)?.phrase || "";
  if (existingPhrase) {
    return { status: "ready", moved: false };
  }

  const token = getContributorTokenSnapshot();
  if (!looksLikeJwt(token)) {
    return {
      status: getContributorSnapshot() ? "invalid" : "noop",
      moved: false,
    };
  }

  hydrationInFlight = (async () => {
    try {
      const response = await fetch("/api/contributor/redeem", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-ziplist-contributor-token": token,
        },
        body: JSON.stringify({ code: storedCode || "", upgrade: true }),
      });
      const payload = await response.json().catch(() => ({}));

      if (!response.ok || !payload.valid || !payload.token) {
        if (
          response.status === 400 ||
          response.status === 401 ||
          response.status === 410
        ) {
          return {
            status: "invalid",
            moved: false,
            error: payload.error || "",
          };
        }
        return { status: "offline", moved: false, error: payload.error || "" };
      }

      const nextCredential = payload.phrase || payload.code || storedCode;
      if (nextCredential) {
        saveStoredSupporterCode(nextCredential);
      }
      setContributorStatus(true, payload.token);

      const resolvedPhrase =
        parseFourWordPasskey(readStoredSupporterCode())?.phrase ||
        parseFourWordPasskey(payload.phrase)?.phrase ||
        "";
      return {
        status: resolvedPhrase ? "ready" : "invalid",
        moved: Boolean(nextCredential && nextCredential !== storedCode),
      };
    } catch (error) {
      console.warn(
        "[ContributorPass] Passport hydration will retry next visit:",
        error,
      );
      return { status: "offline", moved: false };
    }
  })().finally(() => {
    hydrationInFlight = null;
  });

  return hydrationInFlight;
}
