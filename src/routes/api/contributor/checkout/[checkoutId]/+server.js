import { json } from "@sveltejs/kit";
import { enforceRateLimit } from "$lib/server/rateLimiter.js";
import {
  getCheckoutById,
  isCheckoutClaimExpired,
} from "$lib/server/payments/paymentStore.js";
import {
  hashContributorCode,
  hashSensitiveValue,
  timingSafeHexEqual,
} from "$lib/server/contributor/licenseCrypto.js";
import {
  createLicenseForCheckout,
  issueTokenForLicense,
} from "$lib/server/contributor/licenseStore.js";
import { grantPassportStamp } from "$lib/server/contributor/stampLedger.js";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };
// Dedicated claim bucket sized for the 2.5s success-page poll loop + refresh
// so paying buyers never collide with the shared global rate limiter.
const CLAIM_RATE_WINDOW_MS = 60_000;
const CLAIM_RATE_LIMIT = 120;

export async function GET(event) {
  const rateResponse = await enforceRateLimit(event, {
    bucket: "contributor-claim",
    windowMs: CLAIM_RATE_WINDOW_MS,
    max: CLAIM_RATE_LIMIT,
  });
  if (rateResponse) return rateResponse;

  const checkoutId = event.params.checkoutId;
  const claimToken = event.request.headers.get("x-claim-token") || "";
  const checkout = await getCheckoutById(checkoutId);

  if (!checkout) {
    return json(
      { error: "Open ZipList and start Passport checkout again." },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  // Claim expiry only applies to unpaid checkouts: a buyer whose Square
  // payment already landed must always be able to claim what they paid for.
  if (checkout.status !== "paid" && isCheckoutClaimExpired(checkout)) {
    return json(
      {
        error:
          "This checkout link expired. Start checkout again or check your email receipt.",
      },
      { status: 410, headers: NO_STORE_HEADERS },
    );
  }

  if (
    !claimToken ||
    !timingSafeHexEqual(checkout.claimTokenHash, hashSensitiveValue(claimToken))
  ) {
    return json(
      { error: "Open this link in the same browser used for checkout." },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  if (checkout.status !== "paid") {
    return json(
      { status: checkout.status || "pending" },
      { headers: NO_STORE_HEADERS },
    );
  }

  try {
    const { license, code, phrase, codeHash } =
      await createLicenseForCheckout(checkout);
    const resolvedHash = codeHash || (code ? hashContributorCode(code) : "");
    const visaStamps = await grantPassportStamp({
      codeHash: resolvedHash,
      app: "ziplist",
    });
    const token = issueTokenForLicense(license, { visaStamps });

    return json(
      {
        status: "paid",
        code,
        phrase,
        token,
        license,
        visaStamps,
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    if (error?.code === "PASSPORT_CONFLICT") {
      return json(
        {
          status: "conflict",
          code: error.code,
          error: error.message,
        },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }
    console.error(
      "[ContributorCheckout] Paid checkout but license issue failed:",
      checkoutId,
      error,
    );
    return json({ status: "processing" }, { headers: NO_STORE_HEADERS });
  }
}
