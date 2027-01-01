import crypto from "crypto";
import { env } from "$env/dynamic/private";
import {
  codeInput,
  formatCode,
  idInput,
  kdfInput,
  normalizeCode,
  normalizePassphrase,
  parseFourWordPasskey,
  PASSKEY_INDEX_ITERATIONS,
  passkeyIndexSalt,
  phraseFromHash,
  phraseInput,
} from "$lib/softstack-passport/index.js";
import { normalizeContributorCode } from "../contributorCodes.js";
import { PRICING } from "$lib/config/pricing.js";

const TOKEN_ALG = "HS256";
const TOKEN_VERSION = 1;
// This app's stamp on a SoftStack passport. Verification only accepts it.
const PASSPORT_STAMP = "ziplist";

// Server-side token lifetime. Mirrors the client lifetime pass.
const TOKEN_TTL_SECONDS = PRICING.termDays * 24 * 60 * 60;

// Minimum signing-key length. 32 chars so the HMAC key carries real entropy
// and isn't a short shared value reused from elsewhere.
const MIN_SECRET_LENGTH = 32;

export function getContributorSecret() {
  // Only the dedicated secret — no fallback to unrelated cookie/auth secrets,
  // which would silently let one credential sign contributor licenses.
  // One shared passport secret across TalkType, ZipList, QRBuddy and ProMapper.
  const canonical = env.SOFTSTACK_PASSPORT_SECRET?.trim();
  if (canonical && canonical.length >= MIN_SECRET_LENGTH) {
    return canonical;
  }

  const isProd =
    (process.env.NODE_ENV === "production" || env.NETLIFY === "true") &&
    !process.env.VITEST;
  if (!isProd) {
    const legacy = env.CONTRIBUTOR_LICENSE_SECRET?.trim();
    if (legacy && legacy.length >= MIN_SECRET_LENGTH) {
      return legacy;
    }
  }

  throw new Error(
    `SOFTSTACK_PASSPORT_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters`,
  );
}

/**
 * Read-only legacy signing secret (pre-SoftStack migration).
 * Used ONLY to verify and migrate already-issued ZipList contributor tokens
 * from browsers unlocked before SOFTSTACK_PASSPORT_SECRET rolled out.
 * Never used to sign new tokens or mint new licenses.
 */
export function getLegacyContributorSecret() {
  const legacy = env.CONTRIBUTOR_LICENSE_SECRET?.trim();
  if (!legacy || legacy.length < MIN_SECRET_LENGTH) return null;
  const canonical = env.SOFTSTACK_PASSPORT_SECRET?.trim();
  if (canonical && legacy === canonical) return null;
  return legacy;
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function hmacHex(value, secret = getContributorSecret()) {
  return crypto
    .createHmac("sha256", secret)
    .update(value)
    .digest("hex")
    .toUpperCase();
}

export function generateClaimToken() {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashSensitiveValue(value, secret = getContributorSecret()) {
  return hmacHex(value, secret).toLowerCase();
}

export function normalizePasskeyPhrase(value) {
  return normalizePassphrase(value);
}

export function vaultHashForCode(code) {
  const normalized = normalizeCode(code);
  if (!normalized) return "";
  return crypto.createHash("sha256").update(idInput(normalized)).digest("hex");
}

export function safeCodeHash(code) {
  const raw = String(code ?? "").trim();
  if (!raw) return "";
  if (normalizeCode(raw)) return vaultHashForCode(raw);
  return crypto
    .createHash("sha256")
    .update(`softstack-passport-id:${raw.toUpperCase()}`)
    .digest("hex");
}

export function generatePasskeyPhrase(seed, secret = getContributorSecret()) {
  const cleanSeed = seed?.toString().trim() || "";
  if (!cleanSeed) {
    throw new Error("Passkey phrase seed is required");
  }
  const parsed = parseFourWordPasskey(cleanSeed);
  if (parsed) {
    return parsed.phrase;
  }
  const digest = hmacHex(phraseInput(cleanSeed), secret).toLowerCase();
  return phraseFromHash(digest);
}

export function generateLicenseCode(seed, secret = getContributorSecret()) {
  const cleanSeed = seed?.toString().trim() || "";
  if (!cleanSeed) {
    throw new Error("License code seed is required");
  }
  const parsed = parseFourWordPasskey(cleanSeed);
  const phrase = parsed
    ? parsed.phrase
    : generatePasskeyPhrase(cleanSeed, secret);
  const digest = hmacHex(codeInput(phrase), secret);
  return formatCode(digest.slice(0, 12));
}

export function hashPasskeyPhrase(phrase, secret = getContributorSecret()) {
  const normalized = normalizePassphrase(phrase);
  if (!normalized) return "";
  return crypto
    .pbkdf2Sync(
      kdfInput(normalized),
      passkeyIndexSalt(secret),
      PASSKEY_INDEX_ITERATIONS,
      32,
      "sha256",
    )
    .toString("hex");
}

export function licenseIdForCheckout(
  checkoutId,
  secret = getContributorSecret(),
) {
  const hex = hmacHex(`ziplist-license-id:${checkoutId}`, secret).toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function hashContributorCode(code, secret = getContributorSecret()) {
  const normalized = normalizeContributorCode(code)
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
  return hashSensitiveValue(normalized, secret);
}

export function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function stampLedgerIdForCodeHash(
  codeHash,
  secret = getContributorSecret(),
) {
  const clean = String(codeHash ?? "")
    .trim()
    .toLowerCase();
  if (!clean) return "";
  return crypto
    .createHmac("sha256", secret)
    .update(`softstack-stamp-ledger:${clean}`)
    .digest("hex")
    .toLowerCase();
}

function checkoutPhraseKey(secret = getContributorSecret()) {
  return crypto
    .createHash("sha256")
    .update(`softstack-checkout-phrase-v1:${secret}`)
    .digest();
}

/**
 * Encrypt a user-supplied target 4-word passkey for short-lived pending
 * checkout storage so Netlify Blobs never holds plaintext passkeys at rest.
 */
export function sealCheckoutPhrase(phrase, secret = getContributorSecret()) {
  const parsed = parseFourWordPasskey(phrase);
  if (!parsed) throw new Error("Invalid 4-word passkey");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    checkoutPhraseKey(secret),
    iv,
  );
  const ct = Buffer.concat([
    cipher.update(parsed.phrase, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString("base64url"),
    tag: tag.toString("base64url"),
    ct: ct.toString("base64url"),
  };
}

export function openCheckoutPhrase(sealed, secret = getContributorSecret()) {
  if (
    !sealed ||
    typeof sealed !== "object" ||
    sealed.v !== 1 ||
    typeof sealed.iv !== "string" ||
    typeof sealed.tag !== "string" ||
    typeof sealed.ct !== "string"
  ) {
    return "";
  }
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      checkoutPhraseKey(secret),
      Buffer.from(sealed.iv, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(sealed.ct, "base64url")),
      decipher.final(),
    ]).toString("utf8");
    return parseFourWordPasskey(plaintext)?.phrase || "";
  } catch {
    return "";
  }
}

export function issueContributorToken(
  payload,
  secret = getContributorSecret(),
) {
  const header = { alg: TOKEN_ALG, typ: "JWT" };
  const issuedAt = Math.floor(Date.now() / 1000);
  const isLifetime = payload?.lifetime === true || payload?.exp === null;
  const body = {
    ...payload,
    v: TOKEN_VERSION,
    iat: issuedAt,
  };
  if (isLifetime) {
    delete body.exp;
  } else {
    body.exp = Number.isFinite(payload.exp)
      ? payload.exp
      : issuedAt + TOKEN_TTL_SECONDS;
  }

  const encodedHeader = base64url(JSON.stringify(header));
  const encodedBody = base64url(JSON.stringify(body));
  const signature = crypto
    .createHmac("sha256", secret)
    .update(`${encodedHeader}.${encodedBody}`)
    .digest("base64url");

  return `${encodedHeader}.${encodedBody}.${signature}`;
}

export function verifyContributorToken(token, secret = getContributorSecret()) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedBody, signature] = parts;
  if (!encodedHeader || !encodedBody || !signature) return null;

  let header;
  try {
    header = JSON.parse(
      Buffer.from(encodedHeader, "base64url").toString("utf8"),
    );
  } catch {
    return null;
  }
  if (header?.alg !== TOKEN_ALG) return null;

  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(`${encodedHeader}.${encodedBody}`)
    .digest("base64url");

  const signatureBuffer = Buffer.from(signature, "base64url");
  const expectedBuffer = Buffer.from(expectedSignature, "base64url");

  if (
    signatureBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)
  ) {
    return null;
  }

  let body;
  try {
    body = JSON.parse(Buffer.from(encodedBody, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  // Lifetime tokens carry no exp; every other token MUST carry a finite exp.
  // A missing exp must never mean "valid forever".
  if (body?.lifetime === true) {
    if (body.exp !== undefined) return null;
  } else if (typeof body?.exp !== "number" || !Number.isFinite(body.exp)) {
    return null;
  }
  if (
    typeof body?.exp === "number" &&
    body.exp <= Math.floor(Date.now() / 1000)
  ) {
    return null;
  }

  // Every app signs with the same shared passport secret, so the signature alone
  // would let one app's token open all four gates. Tokens carry a `stamps` claim
  // naming their app; any present `stamps` claim must be an array naming this
  // app. Legacy tokens with no `stamps` key still verify here, but callers that
  // MINT a licence (upgrade fallback) must additionally require an app binding.
  if (
    body?.stamps !== undefined &&
    (!Array.isArray(body.stamps) || !body.stamps.includes(PASSPORT_STAMP))
  ) {
    return null;
  }

  return body;
}

export function isTokenBoundToZipList(claims) {
  if (!claims || typeof claims !== "object") return false;
  if (claims.app === PASSPORT_STAMP || claims.iss === PASSPORT_STAMP) {
    return true;
  }
  return Boolean(
    (Array.isArray(claims.stamps) && claims.stamps.includes(PASSPORT_STAMP)) ||
    (Array.isArray(claims.visaStamps) &&
      claims.visaStamps.includes(PASSPORT_STAMP)),
  );
}

export function verifyContributorTokenWithLegacy(token) {
  if (!token || typeof token !== "string") return null;
  const currentSecret = getContributorSecret();
  const currentClaims = verifyContributorToken(token, currentSecret);
  if (currentClaims) {
    return {
      claims: currentClaims,
      isLegacySecret: false,
      secret: currentSecret,
    };
  }
  const legacySecret = getLegacyContributorSecret();
  if (!legacySecret) return null;
  const legacyClaims = verifyContributorToken(token, legacySecret);
  if (!legacyClaims) return null;
  return {
    claims: legacyClaims,
    isLegacySecret: true,
    secret: legacySecret,
  };
}
