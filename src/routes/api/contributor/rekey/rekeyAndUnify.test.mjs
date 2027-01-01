import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const CANONICAL_SECRET = "canonical-softstack-passport-secret-32-chars!!";
const TARGET_PHRASE = "umbra-scanner-amplify-cosmos";
const SECOND_PHRASE = "pastel-gecko-hums-softly";

process.env.ZIPLIST_STORAGE_ADAPTER = "memory";
process.env.SOFTSTACK_PASSPORT_SECRET = CANONICAL_SECRET;
process.env.CONTRIBUTOR_UNLOCK_CODES = "ZIPPER";
process.env.CONTRIBUTOR_VOUCHER_LIMIT = "5";

const libBaseUrl = pathToFileURL(
  path.resolve(process.cwd(), "src/lib") + "/",
).href;

const loaderSource = `
const libBaseUrl = ${JSON.stringify(libBaseUrl)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "$env/dynamic/private" || specifier === "$env/dynamic/public") {
    return { url: "virtual:" + specifier, shortCircuit: true };
  }
  if (specifier === "$app/environment") {
    return { url: "virtual:$app/environment", shortCircuit: true };
  }
  if (specifier.startsWith("$lib/")) {
    const target = new URL(specifier.slice(5), libBaseUrl).href;
    return nextResolve(target, context);
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === "virtual:$env/dynamic/private" || url === "virtual:$env/dynamic/public") {
    return {
      format: "module",
      shortCircuit: true,
      source: "export const env = process.env;",
    };
  }
  if (url === "virtual:$app/environment") {
    return {
      format: "module",
      shortCircuit: true,
      source: "export const browser = false; export const dev = true;",
    };
  }
  return nextLoad(url, context);
}
`;

register(
  `data:text/javascript;base64,${Buffer.from(loaderSource).toString("base64")}`,
);

const { POST: rekeyPost } = await import("./+server.js");
const { GET: stampsGet } = await import("../stamps/+server.js");
const { POST: redeemPost } = await import("../redeem/+server.js");
const { GET: checkoutClaimGet } =
  await import("../checkout/[checkoutId]/+server.js");
const {
  generateLicenseCode,
  hashContributorCode,
  hashPasskeyPhrase,
  hashSensitiveValue,
  issueContributorToken,
  openCheckoutPhrase,
  sealCheckoutPhrase,
  timingSafeHexEqual,
  verifyContributorToken,
} = await import("../../../../lib/server/contributor/licenseCrypto.js");
const { saveCheckout } =
  await import("../../../../lib/server/payments/paymentStore.js");
const {
  createLicenseForCheckout,
  findLicenseWithHashesById,
  issueTokenForLicense,
  redeemLicenseByPasskey,
} = await import("../../../../lib/server/contributor/licenseStore.js");
const { grantPassportStamp, movePassportStamp } =
  await import("../../../../lib/server/contributor/stampLedger.js");

let clientCounter = 1;
function makeEvent(urlPath, method, body, headers = {}) {
  const ip = `10.1.0.${clientCounter++}`;
  return {
    request: new Request(`https://ziplist.app${urlPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    getClientAddress: () => ip,
  };
}

// 1. Sealed checkout phrase round-trip + tamper rejection
{
  const sealed = sealCheckoutPhrase(TARGET_PHRASE, CANONICAL_SECRET);
  assert.equal(openCheckoutPhrase(sealed, CANONICAL_SECRET), TARGET_PHRASE);
  assert.equal(
    openCheckoutPhrase(
      { ...sealed, ct: "AAAA" + sealed.ct.slice(4) },
      CANONICAL_SECRET,
    ),
    "",
  );
  assert.equal(
    openCheckoutPhrase(sealed, "wrong-secret-with-at-least-32-characters!!"),
    "",
  );
}

// 2. Unify / Rekey happy path + old passkey retirement + redeem parity
{
  const origCheckoutId = "dennis_ziplist_checkout_01";
  const origCode = generateLicenseCode(origCheckoutId);
  const minted = await createLicenseForCheckout({
    id: origCheckoutId,
    codeHash: hashContributorCode(origCode),
    provider: "square",
  });
  const oldPhrase = minted.phrase;
  const oldToken = issueTokenForLicense(minted.license);

  // Reject unauthenticated and foreign-stamp tokens
  const noAuthRes = await rekeyPost(
    makeEvent("/api/contributor/rekey", "POST", {
      targetPhrase: TARGET_PHRASE,
    }),
  );
  assert.equal(noAuthRes.status, 401);

  const foreignToken = issueContributorToken({
    sub: minted.license.id,
    tier: "contributor",
    stamps: ["talktype"],
  });
  const foreignRes = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: TARGET_PHRASE },
      { "x-ziplist-contributor-token": foreignToken },
    ),
  );
  assert.equal(foreignRes.status, 401);

  // Reject invalid phrase
  const badPhraseRes = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: "not-a-valid-passkey" },
      { "x-ziplist-contributor-token": oldToken },
    ),
  );
  assert.equal(badPhraseRes.status, 400);

  // Unify onto TARGET_PHRASE
  const unifyRes = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: TARGET_PHRASE },
      { "x-ziplist-contributor-token": oldToken },
    ),
  );
  assert.equal(unifyRes.status, 200);
  const unifyPayload = await unifyRes.json();
  assert.equal(unifyPayload.valid, true);
  assert.equal(unifyPayload.phrase, TARGET_PHRASE);
  assert.equal(unifyPayload.code, generateLicenseCode(TARGET_PHRASE));
  assert.equal(unifyPayload.unchanged, false);

  const verifiedClaims = verifyContributorToken(unifyPayload.token);
  assert.equal(verifiedClaims.sub, minted.license.id);
  assert.deepEqual(verifiedClaims.stamps, ["ziplist"]);
  assert.ok(verifiedClaims.visaStamps.includes("ziplist"));

  // Old passkey MUST NOT redeem anymore (prevents cloning)
  const oldRedeemRes = await redeemPost(
    makeEvent("/api/contributor/redeem", "POST", { code: oldPhrase }),
  );
  assert.equal(oldRedeemRes.status, 401);

  // Unified passkey redeems cleanly and returns TARGET_PHRASE (NOT old UUID phrase)
  const newRedeemRes = await redeemPost(
    makeEvent("/api/contributor/redeem", "POST", { code: TARGET_PHRASE }),
  );
  assert.equal(newRedeemRes.status, 200);
  const newRedeemPayload = await newRedeemRes.json();
  assert.equal(newRedeemPayload.valid, true);
  assert.equal(newRedeemPayload.phrase, TARGET_PHRASE);
  assert.equal(newRedeemPayload.code, generateLicenseCode(TARGET_PHRASE));

  // Server record stores hash only and matches TARGET_PHRASE
  const stored = await findLicenseWithHashesById(minted.license.id);
  assert.equal(stored.customPhrase, true);
  assert.ok(
    timingSafeHexEqual(stored.phraseHash, hashPasskeyPhrase(TARGET_PHRASE)),
  );
  assert.equal(stored.phrase, undefined);

  // Idempotent second unify onto same phrase succeeds cleanly
  const sameRes = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: TARGET_PHRASE },
      { "x-ziplist-contributor-token": unifyPayload.token },
    ),
  );
  assert.equal(sameRes.status, 200);
  const samePayload = await sameRes.json();
  assert.equal(samePayload.unchanged, true);

  // GET /api/contributor/stamps returns stamps for authenticated holder
  const stampsRes = await stampsGet(
    makeEvent("/api/contributor/stamps", "GET", undefined, {
      "x-ziplist-contributor-token": unifyPayload.token,
    }),
  );
  assert.equal(stampsRes.status, 200);
  const stampsPayload = await stampsRes.json();
  assert.deepEqual(stampsPayload.stamps, ["ziplist"]);
}

// 3. Conflict protection: second user cannot hijack TARGET_PHRASE (409)
{
  const otherCheckout = "other_holder_checkout_02";
  const otherMinted = await createLicenseForCheckout({
    id: otherCheckout,
    codeHash: hashContributorCode(generateLicenseCode(otherCheckout)),
    provider: "square",
  });
  const otherToken = issueTokenForLicense(otherMinted.license);

  const conflictRes = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: TARGET_PHRASE },
      { "x-ziplist-contributor-token": otherToken },
    ),
  );
  assert.equal(conflictRes.status, 409);

  // Original holder still owns TARGET_PHRASE and second holder still owns theirs
  assert.ok(await redeemLicenseByPasskey(TARGET_PHRASE));
  assert.ok(await redeemLicenseByPasskey(otherMinted.phrase));
}

// 4. Bring Your 4 Words: voucher redemption with targetPhrase stamps exact 4 words
{
  const voucherRes = await redeemPost(
    makeEvent("/api/contributor/redeem", "POST", {
      code: "ZIPPER",
      targetPhrase: SECOND_PHRASE,
    }),
  );
  assert.equal(voucherRes.status, 200);
  const voucherPayload = await voucherRes.json();
  assert.equal(voucherPayload.valid, true);
  assert.equal(voucherPayload.phrase, SECOND_PHRASE);
  assert.equal(voucherPayload.code, generateLicenseCode(SECOND_PHRASE));

  // Redeeming a second voucher targeting the same active passkey must 409
  const dupVoucherRes = await redeemPost(
    makeEvent("/api/contributor/redeem", "POST", {
      code: "ZIPPER",
      targetPhrase: SECOND_PHRASE,
    }),
  );
  assert.equal(dupVoucherRes.status, 409);
}

// 5. Stamp Ledger client signs requests and fails open cleanly
{
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
    });
    return new Response(JSON.stringify({ stamps: ["ziplist", "talktype"] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const stamps = await grantPassportStamp({
    codeHash: hashContributorCode(generateLicenseCode(TARGET_PHRASE)),
    app: "ziplist",
    secret: CANONICAL_SECRET,
    baseUrl: "https://passport-stamps.example.workers.dev",
    fetchImpl: mockFetch,
  });
  assert.deepEqual(stamps, ["ziplist", "talktype"]);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].headers["x-passport-ts"]);
  assert.match(calls[0].headers["x-passport-sig"], /^[a-f0-9]{64}$/);

  const moved = await movePassportStamp({
    fromCodeHash: "a".repeat(64),
    toCodeHash: "b".repeat(64),
    app: "ziplist",
    secret: CANONICAL_SECRET,
    baseUrl: "https://passport-stamps.example.workers.dev",
    fetchImpl: mockFetch,
  });
  assert.deepEqual(moved, ["ziplist", "talktype"]);

  // Fail-open when edge worker is down
  const offlineStamps = await grantPassportStamp({
    codeHash: "b".repeat(64),
    app: "ziplist",
    secret: CANONICAL_SECRET,
    baseUrl: "https://passport-stamps.example.workers.dev",
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.deepEqual(offlineStamps, ["ziplist"]);
}

// 6. Rex P0 regression: upgradeAuthenticatedTokenLicense MUST NOT clone a customPhrase license
{
  const minted = await createLicenseForCheckout({
    id: "rex_clone_guard_checkout_01",
    codeHash: hashContributorCode(
      generateLicenseCode("rex_clone_guard_checkout_01"),
    ),
    provider: "square",
  });
  const oldPhrase = minted.phrase;
  const oldToken = issueTokenForLicense(minted.license);
  const thirdPhrase = "amber-otter-drifts-gently";

  const rekeyed = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: thirdPhrase },
      { "x-ziplist-contributor-token": oldToken },
    ),
  );
  assert.equal(rekeyed.status, 200);
  const rekeyedPayload = await rekeyed.json();

  // Calling upgrade:true with the active JWT for a customPhrase license MUST 401 NEEDS_PASSKEY
  // and MUST NOT mint a brand-new clone license.
  const upgradeRes = await redeemPost(
    makeEvent(
      "/api/contributor/redeem",
      "POST",
      { code: "", upgrade: true },
      { "x-ziplist-contributor-token": rekeyedPayload.token },
    ),
  );
  assert.equal(upgradeRes.status, 401);
  const upgradePayload = await upgradeRes.json();
  assert.equal(upgradePayload.code, "NEEDS_PASSKEY");
  assert.equal(upgradePayload.valid, false);
  assert.equal(upgradePayload.phrase, undefined);

  // 7. Rex P1 regression: retired ZipList passkey cannot be re-bound on voucher OR rekey (409)
  const voucherReuse = await redeemPost(
    makeEvent("/api/contributor/redeem", "POST", {
      code: "ZIPPER",
      targetPhrase: oldPhrase,
    }),
  );
  assert.equal(voucherReuse.status, 409);

  const otherMinted = await createLicenseForCheckout({
    id: "rex_retired_rekey_attempt_02",
    codeHash: hashContributorCode(
      generateLicenseCode("rex_retired_rekey_attempt_02"),
    ),
    provider: "square",
  });
  const rekeyReuse = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: oldPhrase },
      {
        "x-ziplist-contributor-token": issueTokenForLicense(
          otherMinted.license,
        ),
      },
    ),
  );
  assert.equal(rekeyReuse.status, 409);
}

// 8. Backroom pass regressions: fixed-term exp preservation, empty VOUCHER_LIMIT, /stamps JWT refresh
{
  const tenDaysMs = Date.now() + 10 * 86_400_000;
  const fixedLicense = {
    id: "fixed_term_zl_01",
    tier: "contributor",
    source: "square",
    lifetime: false,
    expiresAt: new Date(tenDaysMs).toISOString(),
  };
  const fixedTok = issueTokenForLicense(fixedLicense);
  const fixedClaims = verifyContributorToken(fixedTok);
  assert.equal(fixedClaims.exp, Math.ceil(tenDaysMs / 1000));

  // Empty CONTRIBUTOR_VOUCHER_LIMIT must fall back to default (25), never coerce Number("") -> 0
  const prevLimit = process.env.CONTRIBUTOR_VOUCHER_LIMIT;
  process.env.CONTRIBUTOR_VOUCHER_LIMIT = "   ";
  try {
    const emptyEnvVoucher = await redeemPost(
      makeEvent("/api/contributor/redeem", "POST", { code: "ZIPPER" }),
    );
    assert.equal(emptyEnvVoucher.status, 200);
    const evPayload = await emptyEnvVoucher.json();

    // Token missing visaStamps triggers refreshed token from /api/contributor/stamps
    const legacyShapeToken = issueContributorToken({
      sub: evPayload.license.id,
      tier: "contributor",
      stamps: ["ziplist"],
    });
    const refreshRes = await stampsGet(
      makeEvent("/api/contributor/stamps", "GET", undefined, {
        "x-ziplist-contributor-token": legacyShapeToken,
      }),
    );
    assert.equal(refreshRes.status, 200);
    const refreshPayload = await refreshRes.json();
    assert.deepEqual(refreshPayload.stamps, ["ziplist"]);
    assert.equal(typeof refreshPayload.token, "string");
    assert.deepEqual(verifyContributorToken(refreshPayload.token).visaStamps, [
      "ziplist",
    ]);
  } finally {
    process.env.CONTRIBUTOR_VOUCHER_LIMIT = prevLimit;
  }
}

// 9. Fresh-eyes OC audit regressions: own-license unify-back + claim TTL & header-only enforcement
{
  const minted = await createLicenseForCheckout({
    id: "oc_unify_back_zl_01",
    codeHash: hashContributorCode(generateLicenseCode("oc_unify_back_zl_01")),
    provider: "square",
  });
  const origPhrase = minted.phrase;
  const tok1 = issueTokenForLicense(minted.license);
  const tempPhrase = "coral-falcon-hums-brightly";

  const m1 = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: tempPhrase },
      { "x-ziplist-contributor-token": tok1 },
    ),
  );
  assert.equal(m1.status, 200);
  const m1Payload = await m1.json();

  // Same owner can unify back to their own retired passkey
  const mBack = await rekeyPost(
    makeEvent(
      "/api/contributor/rekey",
      "POST",
      { targetPhrase: origPhrase },
      { "x-ziplist-contributor-token": m1Payload.token },
    ),
  );
  assert.equal(mBack.status, 200);
  assert.ok(await redeemLicenseByPasskey(origPhrase));
  assert.equal(await redeemLicenseByPasskey(tempPhrase), null);

  // Claim endpoint rejects ?claim_token= query fallback (403) and expired claims (410)
  const validClaim = "secret-claim-token-value-123456";
  await saveCheckout({
    id: "claim_header_only_01",
    status: "pending",
    claimTokenHash: hashSensitiveValue(validClaim),
    codeHash: hashContributorCode(generateLicenseCode("claim_header_only_01")),
  });
  const queryRes = await checkoutClaimGet({
    params: { checkoutId: "claim_header_only_01" },
    url: new URL(
      `https://ziplist.app/api/contributor/checkout/claim_header_only_01?claim_token=${validClaim}`,
    ),
    request: new Request(
      `https://ziplist.app/api/contributor/checkout/claim_header_only_01?claim_token=${validClaim}`,
    ),
    getClientAddress: () => "10.9.0.1",
  });
  assert.equal(queryRes.status, 403);

  const headerRes = await checkoutClaimGet({
    params: { checkoutId: "claim_header_only_01" },
    url: new URL(
      "https://ziplist.app/api/contributor/checkout/claim_header_only_01",
    ),
    request: new Request(
      "https://ziplist.app/api/contributor/checkout/claim_header_only_01",
      { headers: { "x-claim-token": validClaim } },
    ),
    getClientAddress: () => "10.9.0.2",
  });
  assert.equal(headerRes.status, 200);

  await saveCheckout({
    id: "claim_expired_02",
    status: "pending",
    claimTokenHash: hashSensitiveValue(validClaim),
    claimExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    codeHash: hashContributorCode(generateLicenseCode("claim_expired_02")),
  });
  const expiredRes = await checkoutClaimGet({
    params: { checkoutId: "claim_expired_02" },
    url: new URL(
      "https://ziplist.app/api/contributor/checkout/claim_expired_02",
    ),
    request: new Request(
      "https://ziplist.app/api/contributor/checkout/claim_expired_02",
      { headers: { "x-claim-token": validClaim } },
    ),
    getClientAddress: () => "10.9.0.3",
  });
  assert.equal(expiredRes.status, 410);

  // A PAID checkout must still be claimable even after the pending-claim window.
  await saveCheckout({
    id: "claim_paid_expired_03",
    status: "paid",
    claimTokenHash: hashSensitiveValue(validClaim),
    claimExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    codeHash: hashContributorCode(generateLicenseCode("claim_paid_expired_03")),
  });
  const paidExpiredRes = await checkoutClaimGet({
    params: { checkoutId: "claim_paid_expired_03" },
    url: new URL(
      "https://ziplist.app/api/contributor/checkout/claim_paid_expired_03",
    ),
    request: new Request(
      "https://ziplist.app/api/contributor/checkout/claim_paid_expired_03",
      { headers: { "x-claim-token": validClaim } },
    ),
    getClientAddress: () => "10.9.0.4",
  });
  assert.equal(paidExpiredRes.status, 200);
}

console.log(
  "✓ ZipList unify, targetPhrase checkout/voucher & stamp ledger tests passed",
);
