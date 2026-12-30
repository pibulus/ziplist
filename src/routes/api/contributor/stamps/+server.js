import { json } from "@sveltejs/kit";
import { enforceRateLimit } from "$lib/server/rateLimiter.js";
import { verifyContributorToken } from "$lib/server/contributor/licenseCrypto.js";
import {
  findLicenseWithHashesById,
  isLicenseExpired,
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

  const stamps = await readPassportStamps({
    codeHash: owned.codeHash,
    app: "ziplist",
  });

  return json({ stamps }, { headers: NO_STORE_HEADERS });
}
