import { env } from "$env/dynamic/private";
import { env as publicEnv } from "$env/dynamic/public";
import { json } from "@sveltejs/kit";
import {
  normalizeCode,
  parseFourWordPasskey,
} from "$lib/softstack-passport/index.js";
import { enforceRateLimit } from "$lib/server/rateLimiter.js";
import {
  generateLicenseCode,
  generatePasskeyPhrase,
  hashPasskeyPhrase,
  timingSafeHexEqual,
  verifyContributorToken,
} from "$lib/server/contributor/licenseCrypto.js";
import {
  clearPasskeyFailures,
  findLicenseWithHashesById,
  isLicenseExpired,
  isPasskeyLockedOut,
  recordPasskeyFailure,
  redeemLicenseByPasskey,
} from "$lib/server/contributor/licenseStore.js";
import {
  isContributorEmailConfigured,
  isValidEmailAddress,
  sendContributorPassportEmail,
} from "$lib/server/email/contributorEmail.js";
import { normalizeContributorCode } from "$lib/server/contributorCodes.js";
import { getCheckoutById } from "$lib/server/payments/paymentStore.js";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };
const EMAIL_RATE_WINDOW_MS = 60_000;
const EMAIL_RATE_LIMIT = 5;

function getAppOrigin(event) {
  return (
    publicEnv.PUBLIC_APP_URL?.trim() ||
    env.APP_URL?.trim() ||
    env.URL?.trim() ||
    event.url.origin
  );
}

export const _isValidEmailAddress = isValidEmailAddress;

export async function POST(event) {
  const rateResponse = await enforceRateLimit(event, {
    bucket: "contributor-email-pass",
    windowMs: EMAIL_RATE_WINDOW_MS,
    max: EMAIL_RATE_LIMIT,
  });
  if (rateResponse) return rateResponse;

  if (!isContributorEmailConfigured()) {
    return json(
      { sent: false, error: "Passport email needs server setup first." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  let body;
  try {
    body = await event.request.json();
  } catch {
    return json(
      { sent: false, error: "Enter an email address to receive the Passport." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const email = typeof body?.email === "string" ? body.email.trim() : "";
  if (!isValidEmailAddress(email)) {
    return json(
      { sent: false, error: "Enter a valid email address." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  try {
    // Header-only token: never accept an ambient credential in the body.
    const rawToken =
      event.request.headers.get("x-ziplist-contributor-token") || "";
    let tokenClaims = null;
    if (rawToken) {
      try {
        tokenClaims = verifyContributorToken(rawToken);
      } catch {
        tokenClaims = null;
      }
    }

    const rawInput = (body?.phrase ?? body?.code ?? "").toString().trim();
    const rawAvatarDataUri =
      typeof body?.avatarDataUri === "string" ? body.avatarDataUri.trim() : "";
    const normalizedCode = normalizeContributorCode(rawInput);
    let canonicalCode = "";
    let canonicalPhrase = "";
    let licenseExpiry = "";
    let isLifetime = false;
    let allowedRecipient = "";
    let verifiedByPasskey = false;

    // 1. Authenticated Passport holder: resolve STRICTLY from tokenClaims.sub
    //    so one holder can never query or exfiltrate another holder's SS- ID.
    if (tokenClaims?.tier === "contributor" && tokenClaims?.sub) {
      const ownedLicense = await findLicenseWithHashesById(tokenClaims.sub);
      if (
        ownedLicense?.checkoutId &&
        ownedLicense.status === "active" &&
        !isLicenseExpired(ownedLicense)
      ) {
        const checkout = await getCheckoutById(ownedLicense.checkoutId);
        allowedRecipient = checkout?.buyerEmail || "";
        const suppliedPhrase = parseFourWordPasskey(rawInput)?.phrase || "";
        if (ownedLicense.customPhrase) {
          // Unified/adopted passkeys are stored only as PBKDF2 hashes server-side:
          // verify the caller-supplied 4-word passkey against the stored hash.
          const phraseMatches = Boolean(
            suppliedPhrase &&
            ownedLicense.phraseHash &&
            timingSafeHexEqual(
              hashPasskeyPhrase(suppliedPhrase),
              ownedLicense.phraseHash,
            ),
          );
          if (phraseMatches) {
            isLifetime = Boolean(
              ownedLicense.lifetime || ownedLicense.source === "voucher",
            );
            licenseExpiry = isLifetime ? "" : ownedLicense.expiresAt || "";
            canonicalPhrase = suppliedPhrase;
            canonicalCode = generateLicenseCode(suppliedPhrase);
          }
        } else {
          const expectedPhrase = generatePasskeyPhrase(ownedLicense.checkoutId);
          const expectedCode = generateLicenseCode(expectedPhrase);
          // If the client also sent a code/phrase, ensure it matches their own license
          const matchesOwner =
            !rawInput ||
            normalizedCode === expectedCode ||
            suppliedPhrase === expectedPhrase;

          if (matchesOwner) {
            isLifetime = Boolean(
              ownedLicense.lifetime || ownedLicense.source === "voucher",
            );
            licenseExpiry = isLifetime ? "" : ownedLicense.expiresAt || "";
            canonicalCode = expectedCode;
            canonicalPhrase = expectedPhrase;
          }
        }
      }
    }

    // 2. Fallback: caller proves ownership with the secret 4-word passkey
    //    (bare SS-/ZL- display IDs are public handles and NEVER unlock email-pass).
    if (!canonicalCode && rawInput && !normalizeCode(rawInput)) {
      if (await isPasskeyLockedOut(rawInput)) {
        return json(
          {
            sent: false,
            error:
              "Too many attempts for this passkey. Try again in 15 minutes.",
          },
          { status: 429, headers: NO_STORE_HEADERS },
        );
      }

      const activeLicense = await redeemLicenseByPasskey(rawInput);
      if (activeLicense?.checkoutId) {
        await clearPasskeyFailures(rawInput);
        verifiedByPasskey = true;
        const checkout = await getCheckoutById(activeLicense.checkoutId);
        allowedRecipient = checkout?.buyerEmail || "";
        const parsedInput = parseFourWordPasskey(rawInput);
        isLifetime = Boolean(
          activeLicense.lifetime || activeLicense.source === "voucher",
        );
        licenseExpiry = isLifetime ? "" : activeLicense.expiresAt || "";
        canonicalPhrase =
          activeLicense.customPhrase && parsedInput
            ? parsedInput.phrase
            : generatePasskeyPhrase(activeLicense.checkoutId);
        canonicalCode = generateLicenseCode(canonicalPhrase);
      } else {
        await recordPasskeyFailure(rawInput);
      }
    }

    if (!canonicalCode) {
      return json(
        { sent: false, error: "Unlock the Passport first before emailing it." },
        { status: 401, headers: NO_STORE_HEADERS },
      );
    }

    // A session token must not be turned into a passkey exfiltration tool:
    // the Passport email only goes to the buyer address on file. A holder who
    // proved ownership with the 4-word passkey may send it to their own inbox.
    if (allowedRecipient) {
      if (email.toLowerCase() !== allowedRecipient.toLowerCase()) {
        return json(
          {
            sent: false,
            error:
              "Passport email can only go to the address this Passport was bought with.",
          },
          { status: 403, headers: NO_STORE_HEADERS },
        );
      }
    } else if (!verifiedByPasskey) {
      return json(
        {
          sent: false,
          error: "Enter your 4-word passkey to email this Passport.",
        },
        { status: 403, headers: NO_STORE_HEADERS },
      );
    }

    const result = await sendContributorPassportEmail({
      to: email,
      code: canonicalCode,
      phrase: canonicalPhrase,
      avatarDataUri: rawAvatarDataUri,
      appOrigin: getAppOrigin(event),
      expiresAt: licenseExpiry,
      lifetime: isLifetime,
    });

    if (!result?.sent) {
      return json(
        {
          sent: false,
          error: "Could not send the email right now. Try again in a moment.",
        },
        { status: 502, headers: NO_STORE_HEADERS },
      );
    }

    return json({ sent: true }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    console.error(
      "[ContributorEmailPass] Failed to dispatch Passport email:",
      error?.message || error,
    );
    return json(
      {
        sent: false,
        error: "Could not send the email right now. Try again in a moment.",
      },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
