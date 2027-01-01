import { env } from "$env/dynamic/private";
import { json } from "@sveltejs/kit";
import {
  normalizeCode,
  parseFourWordPasskey,
} from "$lib/softstack-passport/index.js";
import { enforceRateLimit } from "$lib/server/rateLimiter.js";
import {
  generateLicenseCode,
  generatePasskeyPhrase,
  getLegacyContributorSecret,
  hashContributorCode,
  verifyContributorTokenWithLegacy,
} from "$lib/server/contributor/licenseCrypto.js";
import { grantPassportStamp } from "$lib/server/contributor/stampLedger.js";
import {
  isContributorCodeValid,
  normalizeContributorCode,
  parseContributorCodes,
} from "$lib/server/contributorCodes.js";
import {
  clearPasskeyFailures,
  createVoucherLicense,
  findLicenseByCode,
  isLicenseExpired,
  isPasskeyLockedOut,
  issueTokenForLicense,
  recordPasskeyFailure,
  redeemLicenseByPasskey,
  upgradeAuthenticatedTokenLicense,
} from "$lib/server/contributor/licenseStore.js";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };
const REDEEM_RATE_WINDOW_MS = 15 * 60_000;
const REDEEM_RATE_LIMIT = 10;
const DISPLAY_CODE_RE =
  /^(?:SS|ZL)-([A-F0-9]{4})-([A-F0-9]{4})-([A-F0-9]{4})$/i;

function getManualCodes() {
  return parseContributorCodes(
    env.CONTRIBUTOR_UNLOCK_CODES,
    env.CONTRIBUTOR_UNLOCK_CODE,
  );
}

export async function POST(event) {
  const rateResponse = await enforceRateLimit(event, {
    bucket: "contributor-redeem",
    windowMs: REDEEM_RATE_WINDOW_MS,
    max: REDEEM_RATE_LIMIT,
  });
  if (rateResponse) return rateResponse;

  let body;
  try {
    body = await event.request.json();
  } catch {
    return json(
      { valid: false, error: "Enter a 4-word passkey to unlock." },
      { status: 400 },
    );
  }

  try {
    const rawCode = (body?.phrase ?? body?.code ?? "").toString().trim();
    const normalizedCode = normalizeContributorCode(rawCode);
    const isUpgradeRequest = body?.upgrade === true;
    const rawToken =
      event.request.headers.get("x-ziplist-contributor-token") ||
      (typeof body?.token === "string" ? body.token.trim() : "");
    const isFourWordInput = Boolean(rawCode && parseFourWordPasskey(rawCode));
    const isDisplayCodeInput = Boolean(
      rawCode && (normalizeCode(rawCode) || DISPLAY_CODE_RE.test(rawCode)),
    );

    // Authenticated Passport upgrade / phrase hydration path:
    // Never hijacks an explicit 4-word passkey submission (switching Passports always works).
    // Verifies either a canonical SOFTSTACK_PASSPORT_SECRET token or a read-only legacy
    // CONTRIBUTOR_LICENSE_SECRET token and upgrades it onto a canonical v2 4-word passkey.
    if (
      rawToken &&
      !isFourWordInput &&
      (isUpgradeRequest || isDisplayCodeInput || !rawCode)
    ) {
      let verified = null;
      try {
        verified = verifyContributorTokenWithLegacy(rawToken);
      } catch {
        verified = null;
      }

      if (verified?.claims?.tier === "contributor") {
        const upgraded = await upgradeAuthenticatedTokenLicense({
          rawCode,
          tokenClaims: verified.claims,
          rawToken,
          isLegacySecret: verified.isLegacySecret,
          legacySecret: getLegacyContributorSecret(),
          allowFallbackUpgrade:
            isUpgradeRequest || verified.isLegacySecret || !rawCode,
        });
        if (upgraded?.expired) {
          const when = upgraded.license?.expiresAt
            ? new Date(upgraded.license.expiresAt).toISOString().slice(0, 10)
            : "recently";
          return json(
            {
              valid: false,
              expired: true,
              error: `This Passport lapsed on ${when}. Renew it and the lists open again.`,
            },
            { status: 401, headers: NO_STORE_HEADERS },
          );
        }
        if (
          upgraded?.forbidden &&
          isUpgradeRequest &&
          (upgraded.needsPasskey || !rawCode)
        ) {
          return json(
            {
              valid: false,
              code: upgraded.needsPasskey ? "NEEDS_PASSKEY" : "TOKEN_INVALID",
              error: upgraded.needsPasskey
                ? "Enter the unified 4-word passkey to link this device."
                : "This Passport session could not be verified. Enter a 4-word passkey to link.",
            },
            { status: 401, headers: NO_STORE_HEADERS },
          );
        }
        if (isUpgradeRequest && !upgraded) {
          return json(
            {
              valid: false,
              code: "TOKEN_INVALID",
              error:
                "This Passport session could not be verified. Enter a 4-word passkey to link.",
            },
            { status: 401, headers: NO_STORE_HEADERS },
          );
        }
        if (upgraded && !upgraded.forbidden) {
          const existingStamps = Array.isArray(verified?.claims?.visaStamps)
            ? verified.claims.visaStamps
            : Array.isArray(verified?.claims?.stamps)
              ? verified.claims.stamps
              : [];
          const visaStamps = await grantPassportStamp({
            codeHash: upgraded.code ? hashContributorCode(upgraded.code) : "",
            app: "ziplist",
            fallbackStamps: existingStamps,
          });
          return json(
            {
              valid: true,
              token: issueTokenForLicense(upgraded.license, { visaStamps }),
              license: upgraded.license,
              code: upgraded.code,
              phrase: upgraded.phrase,
              visaStamps,
              migrated: Boolean(upgraded.migrated),
            },
            { headers: NO_STORE_HEADERS },
          );
        }
      } else if (isUpgradeRequest) {
        return json(
          {
            valid: false,
            code: "TOKEN_INVALID",
            error:
              "This Passport session could not be verified. Enter a 4-word passkey to link.",
          },
          { status: 401, headers: NO_STORE_HEADERS },
        );
      }
    }

    if (!rawCode || !normalizedCode) {
      return json(
        { valid: false, error: "Enter a 4-word passkey to unlock." },
        { status: 400 },
      );
    }

    // Bare SS-/ZL- display IDs are public identifiers, never credentials.
    if (isDisplayCodeInput) {
      return json(
        {
          valid: false,
          error:
            "Enter a 4-word passkey to unlock. The SS- display ID is not a passkey.",
        },
        { status: 400 },
      );
    }

    if (await isPasskeyLockedOut(rawCode)) {
      return json(
        {
          valid: false,
          error: "Too many attempts for this passkey. Try again in 15 minutes.",
        },
        { status: 429 },
      );
    }

    const license = await redeemLicenseByPasskey(rawCode);
    if (license) {
      await clearPasskeyFailures(rawCode);
      const parsedInput = parseFourWordPasskey(rawCode);
      const canonicalPhrase =
        license.customPhrase && parsedInput
          ? parsedInput.phrase
          : license.checkoutId
            ? generatePasskeyPhrase(license.checkoutId)
            : generatePasskeyPhrase(rawCode);
      const canonicalCode = generateLicenseCode(canonicalPhrase);
      const visaStamps = await grantPassportStamp({
        codeHash: hashContributorCode(canonicalCode),
        app: "ziplist",
      });

      return json(
        {
          valid: true,
          token: issueTokenForLicense(license, { visaStamps }),
          license,
          code: canonicalCode,
          phrase: canonicalPhrase,
          visaStamps,
        },
        { headers: NO_STORE_HEADERS },
      );
    }

    // A lapsed Passport is not a wrong code: say what happened and when.
    const lapsed = await findLicenseByCode(rawCode);
    if (lapsed && isLicenseExpired(lapsed)) {
      const when = new Date(lapsed.expiresAt).toISOString().slice(0, 10);
      return json(
        {
          valid: false,
          expired: true,
          error: `This Passport lapsed on ${when}. Renew it and the lists open again.`,
        },
        { status: 401 },
      );
    }

    const wordCount = rawCode.split(/[\s_-]+/).filter(Boolean).length;
    if (wordCount >= 2) {
      await recordPasskeyFailure(rawCode);
      return json(
        {
          valid: false,
          error: "Check the 4-word passkey and try once more.",
        },
        { status: 401 },
      );
    }

    const manualCodes = getManualCodes();
    if (manualCodes.length === 0) {
      return json(
        {
          valid: false,
          error:
            "Contributor codes need server setup before they can run here.",
        },
        { status: 503 },
      );
    }

    if (!isContributorCodeValid(normalizedCode, manualCodes)) {
      await recordPasskeyFailure(rawCode);
      return json(
        {
          valid: false,
          error: "Check the 4-word passkey and try once more.",
        },
        { status: 401 },
      );
    }

    // Shared unlock words mint a personal license per redemption so devices
    // don't land in one shared sync room. Optionally binds to an existing
    // cross-app 4-word passkey when `targetPhrase` is provided.
    const rawTargetPhrase =
      typeof body?.targetPhrase === "string" ? body.targetPhrase.trim() : "";
    const voucher = await createVoucherLicense({
      targetPhrase: rawTargetPhrase,
    });
    const visaStamps = await grantPassportStamp({
      codeHash: voucher.codeHash || hashContributorCode(voucher.code),
      app: "ziplist",
    });
    return json(
      {
        valid: true,
        token: issueTokenForLicense(voucher.license, { visaStamps }),
        license: voucher.license,
        code: voucher.code,
        phrase: voucher.phrase,
        visaStamps,
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    if (error?.code === "INVALID_TARGET_PHRASE") {
      return json(
        { valid: false, code: error.code, error: error.message },
        { status: 400 },
      );
    }
    if (error?.code === "PASSPORT_CONFLICT") {
      return json(
        { valid: false, code: error.code, error: error.message },
        { status: 409 },
      );
    }
    if (error?.code === "VOUCHER_LIMIT") {
      return json(
        { valid: false, code: error.code, error: error.message },
        { status: 410 },
      );
    }
    console.error(
      "[ContributorRedeem] Failed to redeem contributor code:",
      error,
    );
    return json(
      { valid: false, error: "Code check needs one more try in a moment." },
      { status: 500 },
    );
  }
}
