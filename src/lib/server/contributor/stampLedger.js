// ═══════════════════════════════════════════════════════════════════════════
// stampLedger — fail-open server client for the SoftStack Edge Stamp Ledger
// ═══════════════════════════════════════════════════════════════════════════
//
// Syncs earned cross-app Visa Stamps across SoftStack apps via the shared
// HMAC-authenticated Cloudflare Worker (passport-stamps.pibulus.workers.dev).
// Strictly fail-open with a tight timeout so checkout, redeem, and rekey NEVER
// block or fail if the edge ledger is unreachable.

import crypto from "node:crypto";
import { env } from "$env/dynamic/private";
import { normalizeStamps } from "$lib/softstack-passport/stamps.js";
import {
  getContributorSecret,
  stampLedgerIdForCodeHash,
} from "./licenseCrypto.js";

const DEFAULT_LEDGER_URL = "https://passport-stamps.pibulus.workers.dev";
const LEDGER_TIMEOUT_MS = 1500;
const DISABLED_VALUES = new Set(["off", "none", "false", "0", "disabled"]);

function resolveLedgerBaseUrl(override) {
  if (typeof override === "string") {
    const clean = override.trim();
    if (!clean || DISABLED_VALUES.has(clean.toLowerCase())) return "";
    return clean.replace(/\/+$/, "");
  }
  const configured = env.PASSPORT_STAMPS_URL?.trim();
  if (configured) {
    if (DISABLED_VALUES.has(configured.toLowerCase())) return "";
    return configured.replace(/\/+$/, "");
  }
  if (
    process.env.NODE_ENV === "test" ||
    process.env.VITEST ||
    process.env.ZIPLIST_STORAGE_ADAPTER === "memory"
  ) {
    return "";
  }
  return DEFAULT_LEDGER_URL;
}

function signRequest(secret, method, pathname, timestamp, rawBody) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${method.toUpperCase()}\n${pathname}\n${timestamp}\n${rawBody}`)
    .digest("hex")
    .toLowerCase();
}

async function callLedger({
  method,
  pathname,
  body,
  secret,
  baseUrl,
  fetchImpl = fetch,
  timeoutMs = LEDGER_TIMEOUT_MS,
}) {
  const resolvedBase = resolveLedgerBaseUrl(baseUrl);
  if (!resolvedBase) return null;

  let signingSecret = secret;
  if (!signingSecret) {
    try {
      signingSecret = getContributorSecret();
    } catch {
      return null;
    }
  }
  if (!signingSecret || signingSecret.length < 32) return null;

  const rawBody = body !== undefined ? JSON.stringify(body) : "";
  const ts = String(Date.now());
  const sig = signRequest(signingSecret, method, pathname, ts, rawBody);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${resolvedBase}${pathname}`, {
      method,
      headers: {
        "x-passport-ts": ts,
        "x-passport-sig": sig,
        ...(rawBody ? { "Content-Type": "application/json" } : {}),
      },
      ...(rawBody ? { body: rawBody } : {}),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return Array.isArray(data?.stamps) ? data.stamps : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function grantPassportStamp({
  codeHash,
  app = "ziplist",
  fallbackStamps = [],
  secret,
  baseUrl,
  fetchImpl = fetch,
} = {}) {
  const fallback = normalizeStamps([...fallbackStamps, app], app);
  if (!codeHash) return fallback;
  let signingSecret = secret;
  if (!signingSecret) {
    try {
      signingSecret = getContributorSecret();
    } catch {
      return fallback;
    }
  }
  const ledgerId = stampLedgerIdForCodeHash(codeHash, signingSecret);
  if (!ledgerId) return fallback;

  const stamps = await callLedger({
    method: "POST",
    pathname: `/v1/stamps/${ledgerId}/grant`,
    body: { app },
    secret: signingSecret,
    baseUrl,
    fetchImpl,
  });
  return normalizeStamps(stamps || fallback, app);
}

export async function movePassportStamp({
  fromCodeHash,
  toCodeHash,
  app = "ziplist",
  fallbackStamps = [],
  secret,
  baseUrl,
  fetchImpl = fetch,
} = {}) {
  const fallback = normalizeStamps([...fallbackStamps, app], app);
  if (!toCodeHash) return fallback;
  let signingSecret = secret;
  if (!signingSecret) {
    try {
      signingSecret = getContributorSecret();
    } catch {
      return fallback;
    }
  }
  const toId = stampLedgerIdForCodeHash(toCodeHash, signingSecret);
  if (!toId) return fallback;
  const fromId =
    fromCodeHash && fromCodeHash !== toCodeHash
      ? stampLedgerIdForCodeHash(fromCodeHash, signingSecret)
      : "";

  const stamps = await callLedger({
    method: "POST",
    pathname: `/v1/stamps/${toId}/move`,
    body: { app, ...(fromId ? { fromId } : {}) },
    secret: signingSecret,
    baseUrl,
    fetchImpl,
  });
  return normalizeStamps(stamps || fallback, app);
}

export async function readPassportStamps({
  codeHash,
  app = "ziplist",
  secret,
  baseUrl,
  fetchImpl = fetch,
} = {}) {
  // Uses grant so pre-ledger ZipList holders automatically backfill on visit.
  return grantPassportStamp({ codeHash, app, secret, baseUrl, fetchImpl });
}
