import crypto from "crypto";
import { env } from "$env/dynamic/private";
import { env as publicEnv } from "$env/dynamic/public";
import { json } from "@sveltejs/kit";
import { parseFourWordPasskey } from "$lib/softstack-passport/index.js";
import { enforceRateLimit } from "$lib/server/rateLimiter.js";
import {
  generateClaimToken,
  generateLicenseCode,
  hashContributorCode,
  hashSensitiveValue,
  sealCheckoutPhrase,
} from "$lib/server/contributor/licenseCrypto.js";
import {
  findLicenseByCode,
  isLicenseExpired,
  isRetiredPasskey,
} from "$lib/server/contributor/licenseStore.js";
import {
  createSquareCheckout,
  isSquareCheckoutConfigured,
} from "$lib/server/payments/squareProvider.js";
import { saveCheckout } from "$lib/server/payments/paymentStore.js";

function getAppOrigin(event) {
  return (
    publicEnv.PUBLIC_APP_URL?.trim() ||
    env.APP_URL?.trim() ||
    env.URL?.trim() ||
    event.url.origin
  );
}

export async function POST(event) {
  const rateResponse = await enforceRateLimit(event);
  if (rateResponse) return rateResponse;

  if (!isSquareCheckoutConfigured()) {
    return json(
      {
        error:
          "Square checkout needs server setup first. Contributor codes still work.",
      },
      { status: 503 },
    );
  }

  try {
    const body = await event.request.json().catch(() => ({}));
    const rawTargetPhrase =
      typeof body?.targetPhrase === "string" ? body.targetPhrase.trim() : "";
    let targetPhrase = "";

    if (rawTargetPhrase) {
      targetPhrase = parseFourWordPasskey(rawTargetPhrase)?.phrase || "";
      if (!targetPhrase) {
        return json(
          { error: "Enter all 4 words from an existing Passport to stamp it." },
          { status: 400 },
        );
      }

      if (await isRetiredPasskey(targetPhrase)) {
        return json(
          {
            error:
              "Those 4 words belong to a retired Passport. Enter a current 4-word passkey.",
          },
          { status: 409 },
        );
      }

      const existing = await findLicenseByCode(targetPhrase);
      if (
        existing &&
        existing.status === "active" &&
        !isLicenseExpired(existing)
      ) {
        return json(
          {
            error:
              "Those 4 words already unlock ZipList. Tap 'Already have a Passport key?' to link this device.",
          },
          { status: 409 },
        );
      }
    }

    const checkoutId = crypto.randomUUID();
    const claimToken = generateClaimToken();
    const licenseCode = targetPhrase
      ? generateLicenseCode(targetPhrase)
      : generateLicenseCode(checkoutId);
    const redirectUrl = `${getAppOrigin(event)}/contributor/success?checkout_id=${encodeURIComponent(
      checkoutId,
    )}`;

    const squareCheckout = await createSquareCheckout({
      checkoutId,
      redirectUrl,
    });

    await saveCheckout({
      id: checkoutId,
      provider: squareCheckout.provider,
      status: "pending",
      claimTokenHash: hashSensitiveValue(claimToken),
      codeHash: hashContributorCode(licenseCode),
      ...(targetPhrase
        ? { targetPhraseSealed: sealCheckoutPhrase(targetPhrase) }
        : {}),
      providerCheckoutId: squareCheckout.paymentLinkId,
      providerOrderId: squareCheckout.providerOrderId,
      checkoutUrl: squareCheckout.checkoutUrl,
      shortUrl: squareCheckout.shortUrl,
      amount: squareCheckout.amount,
      currency: squareCheckout.currency,
    });

    return json({
      checkoutId,
      claimToken,
      checkoutUrl: squareCheckout.checkoutUrl,
    });
  } catch (error) {
    console.error("[ContributorCheckout] Failed to start checkout:", error);
    return json(
      { error: "Checkout needs one more try in a moment." },
      { status: 502 },
    );
  }
}
