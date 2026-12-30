import { json } from "@sveltejs/kit";
import { enforceRateLimit } from "$lib/server/rateLimiter.js";
import {
  generateLicenseCode,
  hashContributorCode,
  verifyContributorToken,
} from "$lib/server/contributor/licenseCrypto.js";
import {
  findLicenseWithHashesById,
  isLicenseExpired,
  issueTokenForLicense,
} from "$lib/server/contributor/licenseStore.js";
import { readPassportStamps } from "$lib/server/contributor/stampLedger.js";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(event) {
  const rateResponse = await enforceRateLimit(event, {
    bucket: "contributor-stamps",
    windowMs: 60_000,
    max: 30,
  });
  if (rateResponse) return rateResponse;

  const rawToken =
    event.request.headers.get("x-ziplist-contributor-token") || "";
  if (!rawToken) {
    return json({ stamps: [] }, { status: 401, headers: NO_STORE_HEADERS });
  }

  let claims = null;
  try {
    claims = verifyContributorToken(rawToken);
  } catch {
    claims = null;
  }

  if (!claims || claims.tier !== "contributor" || !claims.sub) {
    return json({ stamps: [] }, { status: 401, headers: NO_STORE_HEADERS });
  }

  const owned = await findLicenseWithHashesById(claims.sub);
  if (!owned || owned.status !== "active" || isLicenseExpired(owned)) {
    return json({ stamps: [] }, { status: 401, headers: NO_STORE_HEADERS });
  }

  const canonicalCodeHash =
    !owned.customPhrase && owned.checkoutId
      ? hashContributorCode(generateLicenseCode(owned.checkoutId))
      : owned.codeHash;
  const stamps = await readPassportStamps({
    codeHash: canonicalCodeHash,
    app: "ziplist",
  });

  const existingVisaStamps = Array.isArray(claims.visaStamps)
    ? claims.visaStamps
    : [];
  const stampsChanged =
    stamps.length !== existingVisaStamps.length ||
    stamps.some((s, i) => s !== existingVisaStamps[i]);
  const token = stampsChanged
    ? issueTokenForLicense(owned, { visaStamps: stamps })
    : undefined;

  return json(
    token ? { stamps, token } : { stamps },
    { headers: NO_STORE_HEADERS },
  );
}
