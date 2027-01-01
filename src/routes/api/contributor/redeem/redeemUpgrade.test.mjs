import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const CANONICAL_SECRET = "canonical-softstack-passport-secret-32-chars!!";
const LEGACY_SECRET = "legacy-ziplist-only-license-secret-32-chars!!";

process.env.ZIPLIST_STORAGE_ADAPTER = "memory";
process.env.SOFTSTACK_PASSPORT_SECRET = CANONICAL_SECRET;
process.env.CONTRIBUTOR_LICENSE_SECRET = LEGACY_SECRET;
process.env.CONTRIBUTOR_UNLOCK_CODES = "ZIPPER";
process.env.CONTRIBUTOR_VOUCHER_LIMIT = "1";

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

const { POST } = await import("./+server.js");
const { storage } = await import("../../../../lib/server/storage/index.js");
const {
  generateLicenseCode,
  hashContributorCode,
  issueContributorToken,
  licenseIdForCheckout,
  verifyContributorToken,
} = await import("../../../../lib/server/contributor/licenseCrypto.js");
const { createLicenseForCheckout, redeemLicenseByPasskey } =
  await import("../../../../lib/server/contributor/licenseStore.js");

let clientCounter = 1;
function makeEvent(body, headers = {}) {
  const ip = `10.0.0.${clientCounter++}`;
  return {
    request: new Request("https://ziplist.app/api/contributor/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    getClientAddress: () => ip,
  };
}

// 1. Legacy CONTRIBUTOR_LICENSE_SECRET JWT + ZL- license stored under legacy secret
{
  const checkoutId = "legacy_zl_checkout_9001";
  const legacyCode = "ZL-A1B2-C3D4-E5F6";
  const legacyCodeHash = hashContributorCode(legacyCode, LEGACY_SECRET);
  const legacyId = licenseIdForCheckout(checkoutId, LEGACY_SECRET);
  const futureExpiry = new Date(Date.now() + 180 * 86400000).toISOString();

  await storage.set("contributor-licenses", {
    licenses: [
      {
        id: legacyId,
        codeHash: legacyCodeHash,
        tier: "contributor",
        status: "active",
        source: "square",
        lifetime: false,
        checkoutId,
        createdAt: "2026-10-15T00:00:00.000Z",
        expiresAt: futureExpiry,
      },
    ],
    passkeys: {},
  });

  const legacyToken = issueContributorToken(
    { sub: legacyId, tier: "contributor", source: "square" },
    LEGACY_SECRET,
  );

  const res = await POST(
    makeEvent(
      { code: legacyCode, upgrade: true },
      { "x-ziplist-contributor-token": legacyToken },
    ),
  );
  assert.equal(res.status, 200);
  const payload = await res.json();

  assert.equal(payload.valid, true);
  assert.equal(payload.migrated, true);
  assert.match(payload.phrase, /^[a-z]+-[a-z]+-[a-z]+-[a-z]+$/);
  assert.match(payload.code, /^SS-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);
  assert.equal(
    verifyContributorToken(payload.token, CANONICAL_SECRET)?.sub,
    legacyId,
  );
  const redeemed = await redeemLicenseByPasskey(payload.phrase);
  assert.equal(redeemed?.id, legacyId);
  assert.equal(redeemed?.expiresAt, futureExpiry);
}

// 2. Pre-v2 manual-code legacy token upgrades deterministically even when voucher limit is exhausted
{
  await storage.set("voucher-mints", { count: 999 });

  const legacyManualToken = issueContributorToken(
    {
      sub: "manual-contributor-code",
      tier: "contributor",
      source: "manual-code",
    },
    LEGACY_SECRET,
  );

  const first = await (
    await POST(
      makeEvent(
        { code: "ZIPPER", upgrade: true },
        { "x-ziplist-contributor-token": legacyManualToken },
      ),
    )
  ).json();
  const second = await (
    await POST(
      makeEvent(
        { code: "ZIPPER", upgrade: true },
        { "x-ziplist-contributor-token": legacyManualToken },
      ),
    )
  ).json();

  assert.equal(first.valid, true);
  assert.equal(first.migrated, true);
  assert.equal(first.phrase, second.phrase);
  assert.equal(first.code, second.code);
  assert.equal(first.license.lifetime, true);
  assert.deepEqual(await storage.get("voucher-mints"), { count: 999 });
}

// 3. Token-only browser (no stored code) hydrates cleanly and preserves exp
{
  const expSec = Math.floor(Date.now() / 1000) + 90 * 86400;
  const token = issueContributorToken(
    {
      sub: "token-only-ziplist-42",
      tier: "contributor",
      source: "square",
      stamps: ["ziplist"],
      app: "ziplist",
      exp: expSec,
    },
    CANONICAL_SECRET,
  );

  const res = await POST(
    makeEvent(
      { code: "", upgrade: true },
      { "x-ziplist-contributor-token": token },
    ),
  );
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.valid, true);
  assert.match(payload.phrase, /^[a-z]+-[a-z]+-[a-z]+-[a-z]+$/);
  assert.equal(
    payload.license.expiresAt,
    new Date(expSec * 1000).toISOString(),
  );
}

// 4. Attacker cannot steal another holder's SS- display code
{
  const victimCheckout = "victim_zl_checkout_777";
  const victimCode = generateLicenseCode(victimCheckout, CANONICAL_SECRET);
  await createLicenseForCheckout({
    id: victimCheckout,
    codeHash: hashContributorCode(victimCode, CANONICAL_SECRET),
    provider: "square",
  });

  const attackerToken = issueContributorToken(
    { sub: "attacker-zl-id", tier: "contributor", stamps: ["ziplist"] },
    CANONICAL_SECRET,
  );

  const res = await POST(
    makeEvent(
      { code: victimCode, upgrade: true },
      { "x-ziplist-contributor-token": attackerToken },
    ),
  );
  assert.equal(res.status, 400);
  const payload = await res.json();
  assert.equal(payload.valid, false);
  assert.equal(payload.phrase, undefined);
}

// 5. Reject cross-app tokens, expired legacy tokens, and forged tokens on upgrade
{
  const nowSec = Math.floor(Date.now() / 1000);
  const talktypeToken = issueContributorToken(
    { sub: "tt-1", tier: "contributor", stamps: ["talktype"] },
    CANONICAL_SECRET,
  );
  const unstampedForeignToken = issueContributorToken(
    { sub: "foreign-unstamped-1", tier: "contributor", source: "square" },
    CANONICAL_SECRET,
  );
  const expiredLegacy = issueContributorToken(
    { sub: "old-1", tier: "contributor", exp: nowSec - 60 },
    LEGACY_SECRET,
  );

  for (const badToken of [
    talktypeToken,
    unstampedForeignToken,
    expiredLegacy,
    "not.a.validtoken",
  ]) {
    const res = await POST(
      makeEvent(
        { code: "", upgrade: true },
        { "x-ziplist-contributor-token": badToken },
      ),
    );
    assert.equal(res.status, 401);
    const payload = await res.json();
    assert.equal(payload.valid, false);
    assert.equal(payload.code, "TOKEN_INVALID");
  }
}

// 6. Explicit 4-word passkey switch is never hijacked by an existing token
{
  const targetCheckout = "target_zl_switch";
  const targetCode = generateLicenseCode(targetCheckout, CANONICAL_SECRET);
  const target = await createLicenseForCheckout({
    id: targetCheckout,
    codeHash: hashContributorCode(targetCode, CANONICAL_SECRET),
    provider: "square",
  });

  const otherToken = issueContributorToken(
    { sub: "other-zl-user", tier: "contributor", stamps: ["ziplist"] },
    CANONICAL_SECRET,
  );

  const res = await POST(
    makeEvent(
      { code: target.phrase },
      { "x-ziplist-contributor-token": otherToken },
    ),
  );
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.valid, true);
  assert.equal(payload.phrase, target.phrase);
  assert.equal(payload.code, target.code);
}

console.log("✓ ZipList authenticated upgrade & legacy migration tests passed");
