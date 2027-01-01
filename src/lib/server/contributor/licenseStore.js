import { createHash, randomUUID } from "node:crypto";
import { env } from "$env/dynamic/private";
import { storage } from "../storage/index.js";
import { mutateWithCas } from "../storage/storeLock.js";
import { parseFourWordPasskey } from "$lib/softstack-passport/identity.js";
import { normalizeStamps } from "$lib/softstack-passport/stamps.js";
import { PRICING } from "$lib/config/pricing.js";
import {
  generateLicenseCode,
  generatePasskeyPhrase,
  getContributorSecret,
  hashContributorCode,
  hashPasskeyPhrase,
  isTokenBoundToZipList,
  issueContributorToken,
  licenseIdForCheckout,
  normalizePasskeyPhrase,
  openCheckoutPhrase,
  sealCheckoutPhrase,
  timingSafeHexEqual,
} from "./licenseCrypto.js";

const STORE_KEY = "contributor-licenses";
const VOUCHER_MINTS_KEY = "voucher-mints";
const PASSKEY_LOCKOUT_WINDOW_MS = 15 * 60_000;
const PASSKEY_LOCKOUT_MAX = 5;

function passkeyKey(phraseHash) {
  return `passkey:${phraseHash}`;
}

function passkeyLockoutKey(rawPhrase) {
  const normalized = normalizePasskeyPhrase(rawPhrase);
  if (!normalized) return "";
  const digest = createHash("sha256")
    .update(`passkey-lockout:${normalized}`)
    .digest("hex");
  return `passkey-lockout:${digest}`;
}

export async function isPasskeyLockedOut(rawPhrase) {
  const key = passkeyLockoutKey(rawPhrase);
  if (!key) return false;
  const entry = await storage.get(key);
  if (!entry) return false;
  if (Date.now() - (entry.windowStart || 0) > PASSKEY_LOCKOUT_WINDOW_MS) {
    return false;
  }
  return (entry.count || 0) >= PASSKEY_LOCKOUT_MAX;
}

export async function recordPasskeyFailure(rawPhrase) {
  const key = passkeyLockoutKey(rawPhrase);
  if (!key) return null;
  return mutateWithCas(storage, key, async (data) => {
    const now = Date.now();
    const expired =
      !data || now - (data.windowStart || 0) > PASSKEY_LOCKOUT_WINDOW_MS;
    const next = expired
      ? { count: 1, windowStart: now }
      : { count: (data.count || 0) + 1, windowStart: data.windowStart };
    return { nextData: next, result: next };
  });
}

export async function clearPasskeyFailures(rawPhrase) {
  const key = passkeyLockoutKey(rawPhrase);
  if (!key) return;
  await mutateWithCas(storage, key, async (data) => {
    if (!data || data.count === 0) {
      return { skipWrite: true, result: null };
    }
    const next = { count: 0, windowStart: Date.now() };
    return { nextData: next, result: next };
  });
}

function normalizeLicenseStore(data) {
  return {
    licenses: Array.isArray(data?.licenses) ? [...data.licenses] : [],
    passkeys:
      data?.passkeys && typeof data.passkeys === "object"
        ? { ...data.passkeys }
        : {},
  };
}

async function readStore() {
  const data = (await storage.get(STORE_KEY)) || {};
  return normalizeLicenseStore(data);
}

function publicLicense(license) {
  if (!license) return null;
  const safeLicense = { ...license };
  delete safeLicense.codeHash;
  delete safeLicense.phraseHash;
  return safeLicense;
}

const DISPLAY_CODE_RE =
  /^(?:SS|ZL)-([A-F0-9]{4})-([A-F0-9]{4})-([A-F0-9]{4})$/i;

function extractDisplayCodeHex(value) {
  const match = DISPLAY_CODE_RE.exec(String(value ?? "").trim());
  return match ? `${match[1]}${match[2]}${match[3]}`.toUpperCase() : "";
}

function sameDisplayCode(a, b) {
  const left = extractDisplayCodeHex(a);
  return left !== "" && left === extractDisplayCodeHex(b);
}

function codeCandidates(code) {
  if (!code) return [];
  const clean = code.toString().trim();
  const stripped = clean
    .replace(/^(?:SS|ZL)[-_\s]?/i, "")
    .replace(/[-\s_]/g, "");
  const withoutPrefix = clean.replace(/^(?:SS|ZL)[-_\s]?/i, "");
  const normalizedPhrase =
    parseFourWordPasskey(clean)?.phrase || normalizePasskeyPhrase(clean);
  const candidates = [
    clean,
    normalizedPhrase,
    clean.replace(/[-\s_]/g, ""),
    withoutPrefix,
    `SS-${withoutPrefix}`,
    `ZL-${withoutPrefix}`,
  ].filter(Boolean);
  if (stripped.length === 12) {
    candidates.push(
      `SS-${stripped.slice(0, 4)}-${stripped.slice(4, 8)}-${stripped.slice(8, 12)}`,
    );
    candidates.push(
      `ZL-${stripped.slice(0, 4)}-${stripped.slice(4, 8)}-${stripped.slice(8, 12)}`,
    );
  }
  return [...new Set(candidates)];
}

export async function indexPasskey(phraseHash, codeHash) {
  if (!phraseHash || !codeHash) return null;
  const key = passkeyKey(phraseHash);
  await storage.set(key, { codeHash });
  return { codeHash };
}

export async function lookupCodeHashByPasskey(phraseHash) {
  if (!phraseHash) return null;
  const ref = await storage.get(passkeyKey(phraseHash));
  if (ref?.codeHash) return ref.codeHash;

  const store = await readStore();
  if (store.passkeys?.[passkeyKey(phraseHash)]) {
    return store.passkeys[passkeyKey(phraseHash)];
  }
  const matched = store.licenses.find(
    (candidate) => candidate.phraseHash === phraseHash,
  );
  return matched?.codeHash || null;
}

async function lookupStoredLicenseByHash(candidateHash, store) {
  const direct = store.licenses.find(
    (candidate) =>
      candidate.codeHash === candidateHash ||
      candidate.phraseHash === candidateHash,
  );
  if (direct) return direct;

  const linkedCodeHash =
    store.passkeys?.[passkeyKey(candidateHash)] ||
    (await storage.get(passkeyKey(candidateHash)))?.codeHash;
  if (linkedCodeHash) {
    const linked = store.licenses.find(
      (candidate) => candidate.codeHash === linkedCodeHash,
    );
    if (linked) return linked;
  }

  return null;
}

export async function findLicenseById(id) {
  if (!id || typeof id !== "string") return null;
  const store = await readStore();
  const matched = store.licenses.find((candidate) => candidate.id === id);
  return matched ? publicLicense(matched) : null;
}

/**
 * Internal server helper returning the raw license record (including codeHash
 * and phraseHash) for authenticated ownership checks, rekeying, and Stamp Ledger
 * lookups. Never send this object directly to clients.
 */
export async function findLicenseWithHashesById(id) {
  if (!id || typeof id !== "string") return null;
  const store = await readStore();
  const matched = store.licenses.find((candidate) => candidate.id === id);
  return matched ? { ...matched } : null;
}

/**
 * Returns true if a 4-word passkey was retired via rekey so it cannot be
 * re-bound on checkout, voucher redemption, or another rekey.
 */
export async function isRetiredPasskey(phrase, { allowLicenseId = "" } = {}) {
  const parsed = parseFourWordPasskey(phrase);
  if (!parsed) return false;
  const ref = await storage.get(passkeyKey(hashPasskeyPhrase(parsed.phrase)));
  if (!ref?.retired) return false;
  if (allowLicenseId && ref.retiredById === allowLicenseId) return false;
  return true;
}

export async function findLicenseByCode(
  code,
  { secret = getContributorSecret() } = {},
) {
  if (!code) return null;
  const store = await readStore();

  const parsed = parseFourWordPasskey(code);
  if (parsed) {
    const kdfMatched = await lookupStoredLicenseByHash(
      hashPasskeyPhrase(parsed.phrase, secret),
      store,
    );
    if (kdfMatched) return publicLicense(kdfMatched);
    const legacyMatched = await lookupStoredLicenseByHash(
      hashContributorCode(parsed.phrase, secret),
      store,
    );
    if (legacyMatched) return publicLicense(legacyMatched);
    return null;
  }

  for (const candidate of codeCandidates(code)) {
    const candidateHash = hashContributorCode(candidate, secret);
    const matched = await lookupStoredLicenseByHash(candidateHash, store);
    if (matched) return publicLicense(matched);
  }

  return null;
}

export async function createLicenseForCheckout(checkout) {
  if (!checkout?.id || !checkout?.codeHash) {
    throw new Error("Checkout is missing license data");
  }

  const targetPhrase = checkout.targetPhraseSealed
    ? openCheckoutPhrase(checkout.targetPhraseSealed)
    : parseFourWordPasskey(checkout.targetPhrase || "")?.phrase || "";

  if (targetPhrase && (await isRetiredPasskey(targetPhrase))) {
    const error = new Error(
      "Those 4 words belong to a retired Passport. Enter a current 4-word passkey.",
    );
    error.code = "PASSPORT_CONFLICT";
    throw error;
  }

  let indexTarget = null;
  const result = await mutateWithCas(storage, STORE_KEY, async (raw) => {
    const store = normalizeLicenseStore(raw);
    const existingIdx = store.licenses.findIndex(
      (license) =>
        license.codeHash === checkout.codeHash ||
        license.checkoutId === checkout.id ||
        (checkout.providerPaymentId &&
          license.providerPaymentId === checkout.providerPaymentId),
    );

    if (existingIdx >= 0) {
      const existing = { ...store.licenses[existingIdx] };
      const isSameCheckout =
        existing.checkoutId === checkout.id ||
        (Boolean(checkout.providerPaymentId) &&
          existing.providerPaymentId === checkout.providerPaymentId);

      // Renew an expired license if a fresh checkout targeted its passkey.
      if (!isSameCheckout && isLicenseExpired(existing)) {
        const now = new Date().toISOString();
        let phrase = "";
        let code = "";
        if (existing.customPhrase) {
          if (
            targetPhrase &&
            existing.phraseHash &&
            timingSafeHexEqual(
              hashPasskeyPhrase(targetPhrase),
              existing.phraseHash,
            )
          ) {
            phrase = targetPhrase;
            code = generateLicenseCode(targetPhrase);
          }
        } else {
          phrase =
            targetPhrase ||
            generatePasskeyPhrase(existing.checkoutId || checkout.id);
          code = phrase ? generateLicenseCode(phrase) : "";
        }
        const phraseHash = phrase
          ? hashPasskeyPhrase(phrase)
          : existing.phraseHash;
        existing.status = "active";
        existing.latestCheckoutId = checkout.id;
        existing.providerPaymentId =
          checkout.providerPaymentId || existing.providerPaymentId || null;
        existing.providerOrderId =
          checkout.providerOrderId || existing.providerOrderId || null;
        existing.amount = checkout.amount || existing.amount || null;
        existing.currency = checkout.currency || existing.currency || null;
        existing.renewedAt = now;
        existing.expiresAt = isLifetimeLicense(existing)
          ? null
          : checkout.expiresAt ||
            new Date(
              Date.parse(now) + PRICING.termDays * 24 * 60 * 60 * 1000,
            ).toISOString();
        if (phraseHash) {
          existing.phraseHash = phraseHash;
          store.passkeys[passkeyKey(phraseHash)] = existing.codeHash;
          indexTarget = { phraseHash, codeHash: existing.codeHash };
        }
        store.licenses[existingIdx] = existing;
        return {
          nextData: store,
          result: {
            license: publicLicense(existing),
            code,
            phrase,
            codeHash: existing.codeHash,
            renewed: true,
          },
        };
      }

      const phrase =
        targetPhrase ||
        (existing.customPhrase
          ? ""
          : generatePasskeyPhrase(existing.checkoutId || checkout.id));
      const code = phrase ? generateLicenseCode(phrase) : "";
      const phraseHash = phrase
        ? hashPasskeyPhrase(phrase)
        : existing.phraseHash;
      if (phraseHash) {
        indexTarget = { phraseHash, codeHash: existing.codeHash };
      }

      if (
        phraseHash &&
        (existing.phraseHash !== phraseHash ||
          store.passkeys[passkeyKey(phraseHash)] !== existing.codeHash)
      ) {
        existing.phraseHash = phraseHash;
        store.licenses[existingIdx] = existing;
        store.passkeys[passkeyKey(phraseHash)] = existing.codeHash;
        return {
          nextData: store,
          result: {
            license: publicLicense(existing),
            code,
            phrase,
            codeHash: existing.codeHash,
          },
        };
      }

      return {
        skipWrite: true,
        result: {
          license: publicLicense(existing),
          code,
          phrase,
          codeHash: existing.codeHash,
        },
      };
    }

    const phrase = targetPhrase || generatePasskeyPhrase(checkout.id);
    const code = generateLicenseCode(phrase);
    const codeHash = targetPhrase
      ? hashContributorCode(code)
      : checkout.codeHash;
    const phraseHash = hashPasskeyPhrase(phrase);
    const now = new Date().toISOString();
    const isLifetime = Boolean(
      checkout.lifetime || checkout.provider === "voucher",
    );
    const license = {
      id: licenseIdForCheckout(checkout.id),
      codeHash,
      phraseHash,
      customPhrase: Boolean(targetPhrase),
      tier: "contributor",
      status: "active",
      source: checkout.provider || "unknown",
      lifetime: isLifetime,
      checkoutId: checkout.id,
      providerPaymentId: checkout.providerPaymentId || null,
      providerOrderId: checkout.providerOrderId || null,
      amount: checkout.amount || null,
      currency: checkout.currency || null,
      createdAt: now,
      expiresAt: isLifetime
        ? null
        : checkout.expiresAt ||
          new Date(
            Date.parse(now) + PRICING.termDays * 24 * 60 * 60 * 1000,
          ).toISOString(),
      redeemedAt: null,
      lastSeenAt: null,
    };

    store.licenses.push(license);
    store.passkeys[passkeyKey(phraseHash)] = codeHash;
    indexTarget = { phraseHash, codeHash };

    return {
      nextData: store,
      result: { license: publicLicense(license), code, phrase, codeHash },
    };
  });

  if (indexTarget) {
    await indexPasskey(indexTarget.phraseHash, indexTarget.codeHash);
  }
  return result;
}

export async function revokeLicenseForCheckout(checkoutId) {
  if (!checkoutId) return false;
  return mutateWithCas(storage, STORE_KEY, async (raw) => {
    const store = normalizeLicenseStore(raw);
    const targetId = licenseIdForCheckout(checkoutId);
    const idx = store.licenses.findIndex(
      (candidate) =>
        candidate.checkoutId === checkoutId || candidate.id === targetId,
    );
    if (idx === -1) return { skipWrite: true, result: false };
    if (store.licenses[idx].status === "revoked") {
      return { skipWrite: true, result: true };
    }
    const now = new Date().toISOString();
    store.licenses[idx] = {
      ...store.licenses[idx],
      status: "revoked",
      revokedAt: now,
      updatedAt: now,
    };
    return { nextData: store, result: true };
  });
}

export function isLifetimeLicense(license) {
  return Boolean(license?.lifetime === true || license?.source === "voucher");
}

export function licenseExpiresAt(license) {
  if (isLifetimeLicense(license)) return null;
  return license?.expiresAt ? Date.parse(license.expiresAt) : null;
}

export function isLicenseExpired(license, now = Date.now()) {
  if (isLifetimeLicense(license)) return false;
  const expiry = licenseExpiresAt(license);
  return expiry !== null && Number.isFinite(expiry) && expiry <= now;
}

export async function redeemStoredLicense(code) {
  if (!code) return null;

  let indexTarget = null;
  const redeemed = await mutateWithCas(storage, STORE_KEY, async (raw) => {
    const store = normalizeLicenseStore(raw);
    let matchedLicense = null;

    const parsed = parseFourWordPasskey(code);
    if (parsed) {
      const kdfCandidate = await lookupStoredLicenseByHash(
        hashPasskeyPhrase(parsed.phrase),
        store,
      );
      if (
        kdfCandidate?.status === "active" &&
        !isLicenseExpired(kdfCandidate)
      ) {
        matchedLicense = kdfCandidate;
      } else {
        const legacyCandidate = await lookupStoredLicenseByHash(
          hashContributorCode(parsed.phrase),
          store,
        );
        if (
          legacyCandidate?.status === "active" &&
          !isLicenseExpired(legacyCandidate)
        ) {
          matchedLicense = legacyCandidate;
        }
      }
    } else {
      for (const candidate of codeCandidates(code)) {
        const candidateHash = hashContributorCode(candidate);
        const candidateLicense = await lookupStoredLicenseByHash(
          candidateHash,
          store,
        );
        if (
          candidateLicense?.status === "active" &&
          !isLicenseExpired(candidateLicense)
        ) {
          matchedLicense = candidateLicense;
          break;
        }
      }
    }

    if (!matchedLicense) {
      return { skipWrite: true, result: null };
    }

    const idx = store.licenses.findIndex(
      (item) => item.id === matchedLicense.id,
    );
    const updated = { ...matchedLicense };
    const now = new Date().toISOString();
    updated.redeemedAt = updated.redeemedAt || now;
    updated.lastSeenAt = now;

    if (updated.customPhrase) {
      if (updated.phraseHash) {
        store.passkeys[passkeyKey(updated.phraseHash)] = updated.codeHash;
        indexTarget = {
          phraseHash: updated.phraseHash,
          codeHash: updated.codeHash,
        };
      }
    } else if (updated.checkoutId) {
      const phrase = generatePasskeyPhrase(updated.checkoutId);
      const phraseHash = hashPasskeyPhrase(phrase);
      updated.phraseHash = phraseHash;
      store.passkeys[passkeyKey(phraseHash)] = updated.codeHash;
      indexTarget = { phraseHash, codeHash: updated.codeHash };
    }

    if (idx >= 0) store.licenses[idx] = updated;
    return { nextData: store, result: publicLicense(updated) };
  });

  if (redeemed && indexTarget) {
    await indexPasskey(indexTarget.phraseHash, indexTarget.codeHash);
  }
  return redeemed;
}

export async function redeemLicenseByPasskey(rawPhrase) {
  const parsed = parseFourWordPasskey(rawPhrase);
  if (!parsed) return null;
  return redeemStoredLicense(parsed.phrase);
}

async function migrateLicenseRecordToCurrent(existingLicense) {
  if (
    !existingLicense ||
    existingLicense.status !== "active" ||
    !existingLicense.checkoutId ||
    existingLicense.customPhrase
  ) {
    return null;
  }
  if (isLicenseExpired(existingLicense)) {
    return { expired: true, license: publicLicense(existingLicense) };
  }

  const phrase = generatePasskeyPhrase(existingLicense.checkoutId);
  const code = generateLicenseCode(phrase);
  const codeHash = hashContributorCode(code);
  const phraseHash = hashPasskeyPhrase(phrase);
  let indexTarget = { phraseHash, codeHash };

  const migratedLicense = await mutateWithCas(
    storage,
    STORE_KEY,
    async (raw) => {
      const store = normalizeLicenseStore(raw);
      const idx = store.licenses.findIndex(
        (item) =>
          item.id === existingLicense.id ||
          item.checkoutId === existingLicense.checkoutId,
      );
      const now = new Date().toISOString();
      const base = idx >= 0 ? store.licenses[idx] : existingLicense;
      const updated = {
        ...base,
        codeHash,
        phraseHash,
        tier: base.tier || "contributor",
        status: "active",
        redeemedAt: base.redeemedAt || now,
        lastSeenAt: now,
      };
      if (idx >= 0) {
        store.licenses[idx] = updated;
      } else {
        store.licenses.push(updated);
      }
      store.passkeys[passkeyKey(phraseHash)] = codeHash;
      indexTarget = { phraseHash, codeHash };
      return { nextData: store, result: publicLicense(updated) };
    },
  );

  if (indexTarget) {
    await indexPasskey(indexTarget.phraseHash, indexTarget.codeHash);
  }

  return {
    license: migratedLicense,
    code,
    phrase,
  };
}

/**
 * Upgrade/hydrate a browser holding a cryptographically verified ZipList
 * contributor token (current SOFTSTACK_PASSPORT_SECRET or legacy
 * CONTRIBUTOR_LICENSE_SECRET) onto a canonical Passport v2 4-word passkey.
 */
export async function upgradeAuthenticatedTokenLicense({
  rawCode = "",
  tokenClaims,
  rawToken = "",
  isLegacySecret = false,
  legacySecret = null,
  allowFallbackUpgrade = false,
} = {}) {
  if (!tokenClaims || tokenClaims.tier !== "contributor") return null;

  const cleanCode = String(rawCode ?? "").trim();
  const isDisplayCode = Boolean(extractDisplayCodeHex(cleanCode));

  if (cleanCode && isDisplayCode) {
    let matchedLicense = await findLicenseByCode(cleanCode);
    if (!matchedLicense && legacySecret) {
      matchedLicense = await findLicenseByCode(cleanCode, {
        secret: legacySecret,
      });
    }

    if (matchedLicense) {
      const generatedCode = matchedLicense.checkoutId
        ? generateLicenseCode(matchedLicense.checkoutId)
        : "";
      const legacyGeneratedId =
        legacySecret && matchedLicense.checkoutId
          ? licenseIdForCheckout(matchedLicense.checkoutId, legacySecret)
          : "";
      const ownsLicense = Boolean(
        matchedLicense.checkoutId &&
        (tokenClaims.sub === matchedLicense.id ||
          tokenClaims.sub === matchedLicense.checkoutId ||
          (legacyGeneratedId && tokenClaims.sub === legacyGeneratedId) ||
          generatedCode === tokenClaims.sub ||
          sameDisplayCode(generatedCode, tokenClaims.sub) ||
          sameDisplayCode(cleanCode, tokenClaims.sub)),
      );
      if (!ownsLicense || matchedLicense.status !== "active") {
        return { forbidden: true };
      }
      if (isLicenseExpired(matchedLicense)) {
        return { expired: true, license: matchedLicense };
      }

      const migrated = await migrateLicenseRecordToCurrent(matchedLicense);
      if (!migrated) return { forbidden: true };
      if (migrated.expired) return migrated;
      return {
        ...migrated,
        migrated: Boolean(
          isLegacySecret || !sameDisplayCode(cleanCode, migrated.code),
        ),
      };
    }
  }

  if (tokenClaims.sub) {
    const store = await readStore();
    const byId = store.licenses.find(
      (candidate) =>
        candidate.id === tokenClaims.sub ||
        candidate.checkoutId === tokenClaims.sub,
    );
    if (byId) {
      if (byId.status !== "active") return { forbidden: true };
      if (isLicenseExpired(byId)) {
        return { expired: true, license: publicLicense(byId) };
      }
      // Unified/adopted Passports never hold plaintext phrases server-side;
      // never fall through to `canFallback` (which would mint a clone license).
      if (byId.customPhrase) {
        return { forbidden: true, needsPasskey: true };
      }
      if (byId.checkoutId) {
        const migrated = await migrateLicenseRecordToCurrent(byId);
        if (!migrated) return { forbidden: true };
        if (migrated.expired) return migrated;
        return {
          ...migrated,
          migrated: Boolean(
            isLegacySecret ||
            !cleanCode ||
            !sameDisplayCode(cleanCode, migrated.code),
          ),
        };
      }
      return { forbidden: true };
    }
  }

  // Only a ZipList-bound token (or one verified under ZipList's own legacy
  // secret) may mint a fallback licence. Another app's unstamped legacy token
  // signed with the shared passport secret must never become a free ZipList Passport.
  const boundToZipList = isTokenBoundToZipList(tokenClaims);
  const canFallback =
    isLegacySecret ||
    (boundToZipList &&
      (allowFallbackUpgrade ||
        !cleanCode ||
        tokenClaims.source === "manual-code"));
  if (!canFallback) return null;

  const isLifetime = Boolean(
    tokenClaims.lifetime === true ||
    tokenClaims.source === "voucher" ||
    tokenClaims.source === "manual-code",
  );
  const tokenExpIso =
    !isLifetime &&
    typeof tokenClaims.exp === "number" &&
    Number.isFinite(tokenClaims.exp)
      ? new Date(tokenClaims.exp * 1000).toISOString()
      : null;

  const sub = typeof tokenClaims.sub === "string" ? tokenClaims.sub.trim() : "";
  const migrationSeed =
    sub && sub !== "manual-contributor-code"
      ? `legacy_tok_${createHash("sha256")
          .update(`sub:${sub}`)
          .digest("hex")
          .slice(0, 24)}`
      : `legacy_manual_${createHash("sha256")
          .update(`tok:${rawToken || sub || "manual"}`)
          .digest("hex")
          .slice(0, 24)}`;

  const minted = await createLicenseForCheckout({
    id: migrationSeed,
    codeHash: hashContributorCode(generateLicenseCode(migrationSeed)),
    provider: tokenClaims.source || "legacy-upgrade",
    lifetime: isLifetime,
    ...(tokenExpIso ? { expiresAt: tokenExpIso } : {}),
  });
  if (isLicenseExpired(minted.license)) {
    return { expired: true, license: minted.license };
  }

  return {
    ...minted,
    migrated: true,
  };
}

export async function rekeyLicensePasskey({ licenseId, targetPhrase }) {
  const parsed = parseFourWordPasskey(targetPhrase);
  if (!parsed) {
    const error = new Error(
      "Enter a valid 4-word passkey from an existing Passport.",
    );
    error.code = "INVALID_TARGET_PHRASE";
    throw error;
  }

  if (await isRetiredPasskey(parsed.phrase, { allowLicenseId: licenseId })) {
    const error = new Error(
      "Those 4 words belong to a retired Passport. Enter a current 4-word passkey.",
    );
    error.code = "PASSPORT_CONFLICT";
    throw error;
  }

  const newPhrase = parsed.phrase;
  const newCode = generateLicenseCode(newPhrase);
  const newCodeHash = hashContributorCode(newCode);
  const newPhraseHash = hashPasskeyPhrase(newPhrase);

  let oldPhraseHashToRetire = "";
  let newIndexTarget = null;

  const outcome = await mutateWithCas(storage, STORE_KEY, async (raw) => {
    const store = normalizeLicenseStore(raw);
    const idx = store.licenses.findIndex(
      (candidate) => candidate.id === licenseId,
    );
    if (idx < 0) {
      const error = new Error("Active ZipList Passport not found.");
      error.code = "LICENSE_NOT_FOUND";
      throw error;
    }

    const existing = store.licenses[idx];
    if (existing.status !== "active") {
      const error = new Error("This ZipList Passport is not active.");
      error.code = "LICENSE_INACTIVE";
      throw error;
    }
    if (isLicenseExpired(existing)) {
      const error = new Error(
        "This Passport has lapsed. Renew it before unifying.",
      );
      error.code = "PASSPORT_EXPIRED";
      throw error;
    }

    if (
      existing.codeHash === newCodeHash &&
      existing.phraseHash === newPhraseHash
    ) {
      return {
        skipWrite: true,
        result: {
          unchanged: true,
          license: publicLicense(existing),
          code: newCode,
          phrase: newPhrase,
          oldCodeHash: existing.codeHash,
          newCodeHash,
        },
      };
    }

    const linkedHash = store.passkeys[passkeyKey(newPhraseHash)] || null;
    const conflict = store.licenses.find(
      (candidate) =>
        candidate.id !== existing.id &&
        (candidate.codeHash === newCodeHash ||
          candidate.phraseHash === newPhraseHash ||
          (linkedHash && candidate.codeHash === linkedHash)),
    );
    if (conflict) {
      const error = new Error(
        "Those 4 words are already linked to another ZipList Passport. Use Switch passkey instead.",
      );
      error.code = "PASSPORT_CONFLICT";
      throw error;
    }

    const oldCodeHash = existing.codeHash;
    const oldPhraseHash =
      existing.phraseHash ||
      (!existing.customPhrase && existing.checkoutId
        ? hashPasskeyPhrase(generatePasskeyPhrase(existing.checkoutId))
        : "");

    if (oldPhraseHash && oldPhraseHash !== newPhraseHash) {
      delete store.passkeys[passkeyKey(oldPhraseHash)];
      oldPhraseHashToRetire = oldPhraseHash;
    }

    const now = new Date().toISOString();
    const updated = {
      ...existing,
      codeHash: newCodeHash,
      phraseHash: newPhraseHash,
      customPhrase: true,
      rekeyedAt: now,
      lastSeenAt: now,
    };
    store.licenses[idx] = updated;
    store.passkeys[passkeyKey(newPhraseHash)] = newCodeHash;
    newIndexTarget = { phraseHash: newPhraseHash, codeHash: newCodeHash };

    return {
      nextData: store,
      result: {
        unchanged: false,
        license: publicLicense(updated),
        code: newCode,
        phrase: newPhrase,
        oldCodeHash,
        newCodeHash,
      },
    };
  });

  if (newIndexTarget) {
    await indexPasskey(newIndexTarget.phraseHash, newIndexTarget.codeHash);
  }
  if (oldPhraseHashToRetire && oldPhraseHashToRetire !== newPhraseHash) {
    await storage.set(passkeyKey(oldPhraseHashToRetire), {
      retired: true,
      codeHash: null,
      retiredById: licenseId,
    });
  }

  return outcome;
}

export function issueTokenForLicense(license, { visaStamps } = {}) {
  const lifetime = isLifetimeLicense(license);
  const resolvedVisaStamps = normalizeStamps(visaStamps, "ziplist");
  const expMs =
    !lifetime && license?.expiresAt ? Date.parse(license.expiresAt) : NaN;
  const expSec = Number.isFinite(expMs) ? Math.ceil(expMs / 1000) : undefined;
  return issueContributorToken({
    sub: license.id,
    stamps: ["ziplist"],
    visaStamps: resolvedVisaStamps,
    app: "ziplist",
    tier: license.tier || "contributor",
    source: license.source || "license",
    ...(lifetime
      ? { lifetime: true, exp: null }
      : expSec !== undefined
        ? { exp: expSec }
        : {}),
  });
}

// A shared unlock word is a voucher, not a passport. The passport code is the
// Device Sync room, so everyone who typed the same word would share one room
// if we derived a deterministic license from the word. Each redeem mints a
// personal license up to CONTRIBUTOR_VOUCHER_LIMIT (default 25).
async function claimVoucherSlot() {
  const rawStr = String(env.CONTRIBUTOR_VOUCHER_LIMIT ?? "").trim();
  const raw = rawStr ? Number(rawStr) : NaN;
  const max = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 25;
  return mutateWithCas(storage, VOUCHER_MINTS_KEY, async (data) => {
    const count = data?.count || 0;
    if (count >= max) {
      return { skipWrite: true, result: false };
    }
    return { nextData: { count: count + 1 }, result: true };
  });
}

export async function createVoucherLicense({ targetPhrase = "" } = {}) {
  let parsedPhrase = "";
  if (targetPhrase && String(targetPhrase).trim()) {
    parsedPhrase = parseFourWordPasskey(targetPhrase)?.phrase || "";
    if (!parsedPhrase) {
      const error = new Error(
        "Enter a valid 4-word passkey from an existing Passport.",
      );
      error.code = "INVALID_TARGET_PHRASE";
      throw error;
    }
    if (await isRetiredPasskey(parsedPhrase)) {
      const error = new Error(
        "Those 4 words belong to a retired Passport. Enter a current 4-word passkey.",
      );
      error.code = "PASSPORT_CONFLICT";
      throw error;
    }
    const existing = await findLicenseByCode(parsedPhrase);
    if (
      existing &&
      existing.status === "active" &&
      !isLicenseExpired(existing)
    ) {
      const error = new Error(
        "Those 4 words already unlock ZipList. Enter them directly to link this device.",
      );
      error.code = "PASSPORT_CONFLICT";
      throw error;
    }
  }

  if (!(await claimVoucherSlot())) {
    const error = new Error("This unlock word has been fully claimed.");
    error.code = "VOUCHER_LIMIT";
    throw error;
  }
  const id = `voucher_${randomUUID()}`;
  const code = parsedPhrase
    ? generateLicenseCode(parsedPhrase)
    : generateLicenseCode(id);
  const codeHash = hashContributorCode(code);
  return createLicenseForCheckout({
    id,
    codeHash,
    ...(parsedPhrase
      ? { targetPhraseSealed: sealCheckoutPhrase(parsedPhrase) }
      : {}),
    provider: "voucher",
    lifetime: true,
  });
}

export function issueManualContributorToken() {
  return issueContributorToken({
    sub: "manual-contributor-code",
    tier: "contributor",
    source: "manual-code",
  });
}
