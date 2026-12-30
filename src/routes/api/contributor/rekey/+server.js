import { json } from "@sveltejs/kit";
import { parseFourWordPasskey } from "$lib/softstack-passport/index.js";
import { enforceRateLimit } from "$lib/server/rateLimiter.js";
import { verifyContributorToken } from "$lib/server/contributor/licenseCrypto.js";
import {
  issueTokenForLicense,
  rekeyLicensePasskey,
} from "$lib/server/contributor/licenseStore.js";
import { movePassportStamp } from "$lib/server/contributor/stampLedger.js";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };
const REKEY_RATE_WINDOW_MS = 15 * 60_000;
const REKEY_RATE_LIMIT = 5;

export async function POST(event) {
  const rateResponse = await enforceRateLimit(event, {
    bucket: "contributor-rekey",
    windowMs: REKEY_RATE_WINDOW_MS,
    max: REKEY_RATE_LIMIT,
  });
  if (rateResponse) return rateResponse;

  const rawToken =
    event.request.headers.get("x-ziplist-contributor-token") || "";
  if (!rawToken) {
    return json(
      { valid: false, error: "Unlock your ZipList Passport first." },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  let claims = null;
  try {
    claims = verifyContributorToken(rawToken);
  } catch {
    claims = null;
  }

  if (!claims || claims.tier !== "contributor" || !claims.sub) {
    return json(
      {
        valid: false,
        error: "Passport session could not be verified. Re-link and try again.",
      },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  let body;
  try {
    body = await event.request.json();
  } catch {
    return json(
      { valid: false, error: "Enter all 4 words from your other Passport." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const rawTarget = (body?.targetPhrase ?? body?.phrase ?? "").toString().trim();
  const parsed = parseFourWordPasskey(rawTarget);
  if (!parsed) {
    return json(
      {
        valid: false,
        error: "Enter a valid 4-word passkey from your other Passport.",
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const result = await rekeyLicensePasskey({
      licenseId: claims.sub,
      targetPhrase: parsed.phrase,
    });

    const existingStamps = Array.isArray(claims.visaStamps)
      ? claims.visaStamps
      : Array.isArray(claims.stamps)
        ? claims.stamps
        : [];
    const visaStamps = await movePassportStamp({
      fromCodeHash: result.oldCodeHash,
      toCodeHash: result.newCodeHash,
      app: "ziplist",
      fallbackStamps: existingStamps,
    });

    return json(
      {
        valid: true,
        token: issueTokenForLicense(result.license, { visaStamps }),
        license: result.license,
        code: result.code,
        phrase: result.phrase,
        visaStamps,
        unchanged: Boolean(result.unchanged),
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    if (error?.code === "INVALID_TARGET_PHRASE") {
      return json(
        { valid: false, code: error.code, error: error.message },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    if (error?.code === "PASSPORT_CONFLICT") {
      return json(
        { valid: false, code: error.code, error: error.message },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }
    if (
      error?.code === "LICENSE_NOT_FOUND" ||
      error?.code === "LICENSE_INACTIVE" ||
      error?.code === "PASSPORT_EXPIRED"
    ) {
      return json(
        { valid: false, code: error.code, error: error.message },
        { status: 401, headers: NO_STORE_HEADERS },
      );
    }
    console.error("[ContributorRekey] Failed to unify Passport:", error);
    return json(
      { valid: false, error: "Could not unify right now. Try again in a moment." },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
