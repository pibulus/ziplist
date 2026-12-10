import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { writeFileSync } from "node:fs";

// Set up test environment before importing server modules
process.env.ZIPLIST_STORAGE_ADAPTER = "memory";
process.env.CONTRIBUTOR_LICENSE_SECRET =
  "test-contributor-license-secret-key-at-least-32-chars";

const libBaseUrl = pathToFileURL(
  path.resolve(process.cwd(), "src/lib") + "/",
).href;

// Register a minimal ESM resolve/load hook so SvelteKit virtual modules
// ($env/dynamic/private, $env/dynamic/public, $app/environment, $lib/*)
// resolve cleanly under bare `node`.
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

const {
  normalizeContributorCode,
  parseContributorCodes,
  isContributorCodeValid,
} = await import("./contributorCodes.js");

const {
  generateLicenseCode,
  generatePasskeyPhrase,
  hashContributorCode,
  hashPasskeyPhrase,
  normalizePasskeyPhrase,
  vaultHashForCode,
  issueContributorToken,
  verifyContributorToken,
} = await import("./contributor/licenseCrypto.js");

const {
  createLicenseForCheckout,
  createVoucherLicense,
  findLicenseByCode,
  lookupCodeHashByPasskey,
  redeemLicenseByPasskey,
  isPasskeyLockedOut,
  recordPasskeyFailure,
  clearPasskeyFailures,
  issueTokenForLicense,
  isLicenseExpired,
} = await import("./contributor/licenseStore.js");

const {
  buildContributorEmail,
  derivePassportIdentityFromCode,
  isValidEmailAddress,
  sendContributorPassportEmail,
} = await import("./email/contributorEmail.js");
const { ZIPLIST_EMAIL_PNG_BASE64 } =
  await import("./email/ziplistEmailImage.js");

const { POST: emailPassPost } =
  await import("../../routes/api/contributor/email-pass/+server.js");

const {
  isPersonalPassportCode,
  getVaultHash,
  normalizeStoredSupporterCode,
  readStoredSupporterCode,
  healPoisonedPassportStorage,
} = await import("../services/vaultHashStorage.js");
const { extractPairingInput } =
  await import("../services/realtime/qrHandshakeService.js");
const { formatPasskeyInput, formatPasskeyInputWithCaret } =
  await import("../services/realtime/passkeyInput.js");
const { promptManager } =
  await import("../services/transcription/promptManager.js");
const { promptTemplates } =
  await import("../services/transcription/promptTemplates.js");
const {
  parseFourWordPasskey,
  generateMemberIdentity,
  getSyncRoomId,
  ADJECTIVES,
  ANIMALS,
  VERBS,
  PLACES,
} = await import("../softstack-passport/identity.js");

const { dealTips, ABOUT_TIPS } = await import("../config/aboutTips.js");
const { PRICING, CONTRIBUTOR_COPY } = await import("../config/pricing.js");
const { getContributorPriceMoney } =
  await import("./payments/squareProvider.js");
const { saveCheckout, getCheckoutById, markCheckoutEmailSent } =
  await import("./payments/paymentStore.js");
const { PRODUCT_LIMITS } = await import("../constants.js");
const { LIVE_ROOM_TIERS, LIVE_ROOM_TTL_MS, sanitizeLiveListData } =
  await import("../services/realtime/liveListProtocol.js");

// What the page says, what Square charges, and what the relay grants are one
// product. Catch a future annual/once-off or free/paid copy drift here.
assert.deepEqual(getContributorPriceMoney(), { amount: 2900, currency: "AUD" });
assert.equal(PRICING.displayPrice, "A$29");
assert.match(CONTRIBUTOR_COPY.priceLine, /year/i);
assert.match(CONTRIBUTOR_COPY.priceLine, /renew/i);
// A Passport expires like a passport: one payment, twelve months, and no
// automatic charge when it lapses.
assert.equal(PRICING.termDays, 365);
assert.equal(PRODUCT_LIMITS.FREE_MAX_LISTS, 3);
assert.equal(PRODUCT_LIMITS.CONTRIBUTOR_MAX_LISTS, 12);
assert.equal(PRODUCT_LIMITS.FREE_MAX_LIVE_LISTS, 1);
assert.equal(PRODUCT_LIMITS.CONTRIBUTOR_MAX_LIVE_LISTS, 12);
assert.equal(LIVE_ROOM_TTL_MS[LIVE_ROOM_TIERS.FREE], 7 * 86400000);
assert.equal(LIVE_ROOM_TTL_MS[LIVE_ROOM_TIERS.SUPPORTER], 365 * 86400000);
const safeShared = sanitizeLiveListData({
  id: "list-test",
  name: "Groceries",
  items: [],
  primaryColor: "#62c9e8",
  accentColor: "red; position:fixed",
  glowColor: "rgba(98, 201, 232, 0.28)",
});
assert.equal(safeShared.primaryColor, "#62c9e8");
assert.equal(safeShared.accentColor, undefined);
assert.equal(safeShared.glowColor, "rgba(98, 201, 232, 0.28)");

// 1. Contributor code normalization & validation
assert.equal(
  normalizeContributorCode("  zip-patron-123  "),
  "ZIP-PATRON-123",
  "should trim and uppercase",
);
assert.equal(
  normalizeContributorCode(""),
  "",
  "empty string normalizes to empty",
);
assert.equal(normalizeContributorCode(null), "", "null normalizes to empty");
assert.equal(
  normalizeContributorCode(undefined),
  "",
  "undefined normalizes to empty",
);

const parsed = parseContributorCodes(
  "ZIP-AAA, zip-bbb",
  "ZIP-CCC",
  null,
  undefined,
  "",
);
assert.deepEqual(
  parsed,
  ["ZIP-AAA", "ZIP-BBB", "ZIP-CCC"],
  "should parse comma-delimited codes and filter empties",
);

const validCodes = ["ZIP-PATRON-100", "ZIP-SUPPORTER-200", "ZL-ABCD-1234"];

assert.equal(
  isContributorCodeValid("zip-patron-100", validCodes),
  true,
  "case-insensitive match should pass",
);
assert.equal(
  isContributorCodeValid("ZIP-SUPPORTER-200", validCodes),
  true,
  "exact match should pass",
);
assert.equal(
  isContributorCodeValid("abcd 1234", validCodes),
  true,
  "stripped ZL prefix and spaces should still match",
);
assert.equal(
  isContributorCodeValid("ZIP-NOPE", validCodes),
  false,
  "unknown code should fail",
);
assert.equal(
  isContributorCodeValid("", validCodes),
  false,
  "empty code should fail",
);
assert.equal(
  isContributorCodeValid(null, validCodes),
  false,
  "null code should fail",
);
assert.equal(
  isContributorCodeValid(undefined, validCodes),
  false,
  "undefined code should fail",
);
assert.equal(
  isContributorCodeValid("ZIP-PATRON-100-EXTRA", validCodes),
  false,
  "prefix extension should fail",
);
assert.equal(
  isContributorCodeValid("🎸🔥💀", validCodes),
  false,
  "emojis should fail safely",
);
assert.equal(
  isContributorCodeValid("ZIP-PATRON-100", []),
  false,
  "empty allowlist should return false",
);
assert.equal(
  isContributorCodeValid("ZIP-PATRON-100", null),
  false,
  "null allowlist should return false without throwing",
);
assert.equal(
  isContributorCodeValid("ZIP-PATRON-100", undefined),
  false,
  "undefined allowlist should return false without throwing",
);

// 2. 4-Word Passkey generation, normalization & client/server vaultHash parity
assert.equal(
  normalizePasskeyPhrase("  Velvet_Octopus   Drifts--Quietly! "),
  "velvet-octopus-drifts-quietly",
  "normalizePasskeyPhrase should normalize case, punctuation, and whitespace into hyphenated words",
);

const sampleCode = generateLicenseCode("checkout_test_001");
assert.match(
  sampleCode,
  /^SS-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/,
  "generated license code must use SS-XXXX-XXXX-XXXX format",
);

const serverVaultHash = vaultHashForCode(sampleCode);
const clientVaultHash = await getVaultHash(sampleCode);
assert.equal(
  serverVaultHash,
  clientVaultHash,
  "server vaultHashForCode and client getVaultHash must derive the exact same SHA-256 hash",
);

const samplePhrase = generatePasskeyPhrase("checkout_test_001");
const codeFromPhrase = generateLicenseCode(samplePhrase);
assert.equal(
  codeFromPhrase,
  sampleCode,
  "generateLicenseCode must derive identical SS- code from 4-word phrase or checkout seed",
);
const phraseFromCanonicalCode = generatePasskeyPhrase(sampleCode);
assert.notEqual(
  samplePhrase,
  phraseFromCanonicalCode,
  "SS- code must be a one-way derivation from phrase and never reverse-derive the phrase",
);
assert.equal(
  samplePhrase.split("-").length,
  4,
  "generated passkey phrase must be 4 hyphen-separated words",
);

// The first two dictionary words always name the Passport. No single phrase
// gets a special path; spelling/case/spacing on a second device converge.
for (const phrase of [
  "clever-penguin-dreams-uptown",
  `${ADJECTIVES[8].toLowerCase()}-${ANIMALS[12].toLowerCase()}-${VERBS[5]}-${PLACES[7]}`,
  samplePhrase,
]) {
  const parsedPasskey = parseFourWordPasskey(phrase);
  assert.ok(parsedPasskey, `valid shared passkey: ${phrase}`);
  const messyPhrase = `  ${phrase.replaceAll("-", " ").toUpperCase()}  `;
  const identity = generateMemberIdentity(
    await getVaultHash(messyPhrase),
    messyPhrase,
  );
  assert.equal(identity.name, parsedPasskey.name);
  assert.equal(identity.phrase, phrase);
  assert.equal(identity.syncRoomId, getSyncRoomId(phrase));
  assert.equal(await getVaultHash(phrase), identity.syncRoomId);
}
assert.equal(
  generateMemberIdentity("", "clever-penguin-dreams-uptown").name,
  "Clever Penguin",
);
assert.equal(parseFourWordPasskey("clever-penguin-notaword-uptown"), null);

// 3. License store: indexing & redeeming by either 4-word passkey or ZL code
const minted = await createLicenseForCheckout({
  id: "checkout_test_001",
  codeHash: hashContributorCode(sampleCode),
  provider: "square",
});
assert.equal(minted.code, sampleCode);
assert.equal(minted.phrase, samplePhrase);

const phraseHash = hashPasskeyPhrase(samplePhrase);
const indexedCodeHash = await lookupCodeHashByPasskey(phraseHash);
assert.equal(
  indexedCodeHash,
  hashContributorCode(sampleCode),
  "passkey index should map PBKDF2 phraseHash back to license codeHash",
);

const foundByCode = await findLicenseByCode(sampleCode);
assert.ok(foundByCode, "findLicenseByCode should locate license by ZL code");

const foundByPasskey = await findLicenseByCode(
  `  ${samplePhrase.replace(/-/g, " ").toUpperCase()}  `,
);
assert.ok(
  foundByPasskey,
  "findLicenseByCode should locate license by messy 4-word passkey",
);
assert.equal(foundByPasskey.id, foundByCode.id);

const redeemedByCode = await redeemLicenseByPasskey(sampleCode);
assert.equal(
  redeemedByCode,
  null,
  "redeemLicenseByPasskey must reject bare SS- codes",
);

const redeemedByPasskey = await redeemLicenseByPasskey(
  samplePhrase.replace(/-/g, " "),
);
assert.ok(
  redeemedByPasskey,
  "redeemLicenseByPasskey should succeed when given the 4-word passkey",
);
assert.equal(redeemedByPasskey.checkoutId, "checkout_test_001");

// Per-phrase lockout after 5 misses
const missPhrase = "clever-penguin-dreams-uptown";
await clearPasskeyFailures(missPhrase);
for (let i = 0; i < 4; i++) {
  await recordPasskeyFailure(missPhrase);
  assert.equal(await isPasskeyLockedOut(missPhrase), false);
}
await recordPasskeyFailure(missPhrase);
assert.equal(await isPasskeyLockedOut(missPhrase), true);
await clearPasskeyFailures(missPhrase);
assert.equal(await isPasskeyLockedOut(missPhrase), false);

// Voucher slot cap test
process.env.CONTRIBUTOR_VOUCHER_LIMIT = "2";
const voucher1 = await createVoucherLicense();
const voucher2 = await createVoucherLicense();
assert.notEqual(
  voucher1.code,
  voucher2.code,
  "each voucher redemption must mint a unique personal Passport code",
);
assert.equal(
  voucher1.license.lifetime,
  true,
  "voucher (Maestro) licenses must unlock forever",
);
assert.equal(voucher1.license.expiresAt, null);
assert.equal(isLicenseExpired(voucher1.license), false);
const voucherToken = issueTokenForLicense(voucher1.license);
const voucherClaims = verifyContributorToken(voucherToken);
assert.equal(voucherClaims?.lifetime, true);
assert.equal(
  voucherClaims?.exp,
  undefined,
  "lifetime voucher JWT must not stamp a 1-year exp",
);
await assert.rejects(
  () => createVoucherLicense(),
  (err) => err.code === "VOUCHER_LIMIT",
  "exceeding CONTRIBUTOR_VOUCHER_LIMIT should throw VOUCHER_LIMIT",
);

// Email identity parity & lifetime email copy + zero maroon
const zippyIdentity = derivePassportIdentityFromCode(
  "SS-0000-0000-0000",
  "bobcat-crisp-preview-outline",
);
assert.equal(
  zippyIdentity.memberName,
  "Zippy Gecko",
  "email identity must derive from 4-word passkey (matching in-app card)",
);
const lifetimeEmail = buildContributorEmail({
  to: "pablo@example.com",
  code: sampleCode,
  phrase: "bobcat-crisp-preview-outline",
  appOrigin: "https://ziplist.app",
  hasCard: true,
  lifetime: true,
});
assert.ok(lifetimeEmail.html.includes("Zippy Gecko"));
assert.ok(lifetimeEmail.html.includes("Lifetime Passport"));
assert.ok(!lifetimeEmail.html.includes("Good until"));
assert.ok(!lifetimeEmail.html.includes("Yours for a year"));
assert.ok(!/#ad2770|#be185d|#c4125f/i.test(lifetimeEmail.html));

// Auto-dash passkey input helper
assert.equal(formatPasskeyInput("bobcat "), "bobcat-");
assert.equal(formatPasskeyInput("bobcat crisp "), "bobcat-crisp-");
assert.equal(
  formatPasskeyInput("bobcat crisp preview outline "),
  "bobcat-crisp-preview-outline",
);
assert.equal(formatPasskeyInput("MAESTRO"), "maestro");
assert.equal(
  formatPasskeyInput(
    "https://ziplist.app/#unlock=bobcat-crisp-preview-outline",
  ),
  "https://ziplist.app/#unlock=bobcat-crisp-preview-outline",
);
assert.equal(formatPasskeyInput("SS-1234-5678-9ABC"), "SS-1234-5678-9ABC");

// 4. Zero-storage email validation & builder
assert.equal(isValidEmailAddress("pablo@example.com"), true);
assert.equal(isValidEmailAddress("not-an-email"), false);
assert.equal(isValidEmailAddress(""), false);
assert.equal(isValidEmailAddress("a@b"), false);

const builtEmail = buildContributorEmail({
  to: "pablo@example.com",
  code: sampleCode,
  phrase: samplePhrase,
  appOrigin: "https://ziplist.app",
  hasQr: true,
});
assert.equal(builtEmail.subject, "ZipList Passport");
assert.ok(!builtEmail.subject.includes(samplePhrase));
assert.ok(!builtEmail.text.includes("Paid once"));
assert.ok(
  builtEmail.html.includes(samplePhrase),
  "Passport email HTML must include the 4-word passkey",
);
assert.ok(
  builtEmail.text.includes(samplePhrase),
  "Passport email plain text must include the 4-word passkey",
);
assert.ok(
  builtEmail.html.includes("/#unlock="),
  "Passport email HTML must include /#unlock= fragment door with the 4-word passkey",
);
assert.ok(
  builtEmail.html.includes("cid:ziplist-passport-qr"),
  "Passport email HTML must include inline cid:ziplist-passport-qr image",
);
assert.ok(builtEmail.html.includes("cid:ziplist-mark"));
assert.ok(builtEmail.html.includes("#ff6ac2"), "Passport CTA uses brand pink");
if (process.env.ZL_MAIL_PREVIEW) {
  const { default: QRCode } = await import("qrcode");
  const { renderPassportCardPng } = await import("./email/passportCard.js");
  const qr = await QRCode.toDataURL(`https://ziplist.app/u/${sampleCode}`);
  const card = await renderPassportCardPng({
    code: sampleCode,
    phrase: samplePhrase,
    memberName: "Marmot Puddle",
    unlockUrl: `https://ziplist.app/u/${sampleCode}`,
    appLabel: "ZipList Passport",
  });
  const previewEmail = buildContributorEmail({
    to: "pablo@example.com",
    code: sampleCode,
    phrase: samplePhrase,
    memberName: "Marmot Puddle",
    appOrigin: "https://ziplist.app",
    hasCard: true,
  });
  writeFileSync(
    process.env.ZL_MAIL_PREVIEW,
    previewEmail.html
      .replace(
        "cid:ziplist-mark",
        `data:image/png;base64,${ZIPLIST_EMAIL_PNG_BASE64}`,
      )
      .replace("cid:ziplist-passport-qr", qr)
      .replace(
        "cid:ziplist-passport-card",
        `data:image/png;base64,${card.toString("base64")}`,
      ),
  );
}

// An unverified domain must fail closed; never use a generic onboarding sender.
process.env.RESEND_API_KEY = "re_test_dummy_key";
const sentPayloads = [];
const fallbackResult = await sendContributorPassportEmail({
  to: "pablo@example.com",
  code: sampleCode,
  phrase: samplePhrase,
  appOrigin: "https://ziplist.app",
  idempotencyKey: "ziplist-passport/checkout_test_001",
  fetchImpl: async (_url, options) => {
    assert.equal(
      options.headers["Idempotency-Key"],
      "ziplist-passport/checkout_test_001",
    );
    const body = JSON.parse(options.body);
    sentPayloads.push(body);
    return new Response(
      JSON.stringify({
        message: "Simulated Resend upstream failure (test mock)",
      }),
      { status: 403 },
    );
  },
});
assert.equal(fallbackResult.sent, false);
assert.equal(sentPayloads.length, 1);
assert.equal(
  sentPayloads[0].attachments.map((item) => item.content_id).join(","),
  "ziplist-mark,ziplist-passport-card",
  "dispatched payload must attach the mascot and the buyer's passport card",
);
assert.equal(
  Buffer.from(sentPayloads[0].attachments[1].content, "base64")
    .subarray(1, 4)
    .toString("ascii"),
  "PNG",
);
const acceptedEmail = await sendContributorPassportEmail({
  to: "pablo@example.com",
  code: sampleCode,
  phrase: samplePhrase,
  appOrigin: "https://ziplist.app",
  fetchImpl: async () =>
    new Response(JSON.stringify({ id: "email_123" }), { status: 200 }),
});
assert.equal(acceptedEmail.sent, true);
await saveCheckout({
  id: "checkout-email-test",
  providerOrderId: "order-email-test",
});
assert.equal(await markCheckoutEmailSent("checkout-email-test"), true);
assert.equal(await markCheckoutEmailSent("checkout-email-test"), false);
assert.ok((await getCheckoutById("checkout-email-test")).codeEmailSentAt);
const badEmailRes = await emailPassPost({
  request: new Request("https://ziplist.app/api/contributor/email-pass", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "invalid-email", code: sampleCode }),
  }),
  url: new URL("https://ziplist.app/api/contributor/email-pass"),
  getClientAddress: () => "127.0.0.1",
});
assert.equal(
  badEmailRes.status,
  400,
  "email-pass should reject invalid email with 400",
);

const unauthRes = await emailPassPost({
  request: new Request("https://ziplist.app/api/contributor/email-pass", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "friend@example.com",
      code: "SS-0000-0000-0000",
    }),
  }),
  url: new URL("https://ziplist.app/api/contributor/email-pass"),
  getClientAddress: () => "127.0.0.1",
});
assert.equal(
  unauthRes.status,
  401,
  "email-pass should reject unverified code/token with 401",
);

// Cross-account passkey exfiltration regression guard ([CRITICAL-01]):
// Holder A's valid JWT + Holder B's public SS- code MUST return 401 and send 0 emails.
{
  const codeA = generateLicenseCode(
    generatePasskeyPhrase("cross-acct-holder-a"),
  );
  const codeB = generateLicenseCode(
    generatePasskeyPhrase("cross-acct-holder-b"),
  );
  const holderA = await createLicenseForCheckout({
    id: "cross-acct-holder-a",
    codeHash: hashContributorCode(codeA),
    provider: "square",
  });
  const holderB = await createLicenseForCheckout({
    id: "cross-acct-holder-b",
    codeHash: hashContributorCode(codeB),
    provider: "square",
  });
  const holderAToken = issueContributorToken({
    sub: holderA.id,
    tier: "contributor",
  });

  const prevFetch = globalThis.fetch;
  let crossAccountEmailsSent = 0;
  globalThis.fetch = async () => {
    crossAccountEmailsSent += 1;
    return new Response(JSON.stringify({ id: "should_never_send" }), {
      status: 200,
    });
  };
  try {
    const crossRes = await emailPassPost({
      request: new Request("https://ziplist.app/api/contributor/email-pass", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ziplist-contributor-token": holderAToken,
        },
        body: JSON.stringify({
          email: "attacker@example.com",
          code: holderB.code,
        }),
      }),
      url: new URL("https://ziplist.app/api/contributor/email-pass"),
      getClientAddress: () => "127.0.0.1",
    });
    assert.equal(
      crossRes.status,
      401,
      "Holder A JWT must never unlock Holder B's passkey via email-pass",
    );
    assert.equal(
      crossAccountEmailsSent,
      0,
      "Zero emails may be sent on cross-account email-pass attempt",
    );

    const bareCodeRes = await emailPassPost({
      request: new Request("https://ziplist.app/api/contributor/email-pass", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "attacker@example.com",
          code: holderB.code,
        }),
      }),
      url: new URL("https://ziplist.app/api/contributor/email-pass"),
      getClientAddress: () => "127.0.0.1",
    });
    assert.equal(
      bareCodeRes.status,
      401,
      "Bare SS- code without owner JWT must be rejected on email-pass",
    );
    assert.equal(crossAccountEmailsSent, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
}

// 5. Personal Passport code detection & About tips dealer
assert.equal(isPersonalPassportCode(sampleCode), true);
assert.equal(isPersonalPassportCode("SHARED-VOUCHER"), false);
assert.equal(isPersonalPassportCode("https://ziplist.app/"), false);

const deal1 = dealTips({ deck: [] });
assert.equal(deal1.hand.length, 3, "dealTips should deal 3 tips per open");
assert.equal(
  deal1.deck.length,
  ABOUT_TIPS.length - 3,
  "remaining deck should have total - 3 tips",
);

// 6. Poisoned storage self-healing & pairing input parsing
function makeMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

assert.equal(normalizeStoredSupporterCode("HTTPS://ZIPLIST.APP/"), "");
assert.equal(
  normalizeStoredSupporterCode("eyJhbGciOiJIUzI1NiJ9.eyJ2IjoxfQ.sig_part"),
  "",
);

const poisonedStorage = makeMockStorage({
  "ziplist-supporter-passport-code": "HTTPS://ZIPLIST.APP/",
  "ziplist-contributor-token": "HTTPS://ZIPLIST.APP/",
  "ziplist-contributor": "true",
  "ziplist-contributor-expires": String(Date.now() + 86400000),
});
assert.equal(healPoisonedPassportStorage(poisonedStorage), true);
assert.equal(poisonedStorage.getItem("ziplist-supporter-passport-code"), null);
assert.equal(poisonedStorage.getItem("ziplist-contributor-token"), null);
assert.equal(poisonedStorage.getItem("ziplist-contributor"), "false");
assert.equal(poisonedStorage.getItem("ziplist-contributor-expires"), null);

const issuedToken = issueContributorToken({
  tier: "contributor",
  stamps: ["ziplist"],
});
const legacyPhraseStorage = makeMockStorage({
  "ziplist-supporter-passport-code": samplePhrase,
  "ziplist-contributor-token": issuedToken,
  "ziplist-contributor": "true",
  "ziplist-sync-private-phrase": "stale-legacy-room-phrase",
});
assert.equal(healPoisonedPassportStorage(legacyPhraseStorage), true);
assert.equal(
  legacyPhraseStorage.getItem("ziplist-sync-private-phrase"),
  null,
  "legacy private sync phrase must be evicted so all devices meet in the 4-word passkey room",
);
assert.equal(readStoredSupporterCode(legacyPhraseStorage), samplePhrase);
assert.equal(legacyPhraseStorage.getItem("ziplist-contributor"), "true");

const healthyStorage = makeMockStorage({
  "ziplist-supporter-passport-code": samplePhrase,
  "ziplist-contributor-token": issuedToken,
  "ziplist-contributor": "true",
});
assert.equal(healPoisonedPassportStorage(healthyStorage), false);
assert.equal(readStoredSupporterCode(healthyStorage), samplePhrase);
assert.equal(healthyStorage.getItem("ziplist-contributor"), "true");

const tokenOnlyStorage = makeMockStorage({
  "ziplist-contributor-token": issuedToken,
  "ziplist-contributor": "true",
});
assert.equal(
  readStoredSupporterCode(tokenOnlyStorage),
  "",
  "readStoredSupporterCode must never fall back to reading raw JWT token",
);
assert.equal(healPoisonedPassportStorage(tokenOnlyStorage), false);
assert.equal(tokenOnlyStorage.getItem("ziplist-contributor"), "true");

assert.equal(extractPairingInput("https://ziplist.app/"), null);
assert.equal(extractPairingInput("https://ziplist.app/passport"), null);
assert.deepEqual(
  extractPairingInput(
    "https://ziplist.app/#code=clever-penguin-dreams-uptown&sync=mossy-otter",
  ),
  { code: "clever-penguin-dreams-uptown", phrase: "mossy-otter" },
);
assert.deepEqual(
  extractPairingInput("https://ziplist.app/u/clever-penguin-dreams-uptown"),
  { code: "clever-penguin-dreams-uptown", phrase: "" },
);
assert.deepEqual(extractPairingInput("  clever penguin dreams uptown  "), {
  code: "clever penguin dreams uptown",
  phrase: "",
});

// 7. Checklist transcription prompt stays plain (no TalkType rewrite personas)
assert.deepEqual(Object.keys(promptTemplates), ["standard"]);
assert.deepEqual(Object.keys(promptTemplates.standard), ["transcribeAudio"]);
const renderedPrompt = promptManager.getPrompt("transcribeAudio", {
  existingItemsContext: "The current list is empty.",
  existingTagsContext: "",
});
assert.match(renderedPrompt, /listening ear inside ZipList/);
assert.doesNotMatch(renderedPrompt, /matey|Victorian|l33t/i);

// 8. Audit regressions: avatar magic bytes, caret-safe passkey input, legacy token term
const { sanitizeEmailAvatarDataUri } = await import("./email/passportCard.js");
const { readContributorTerm } = await import("../index.js");

// Corrupt base64 PNG/JPEG must fall back to DiceBear instead of rendering blank in resvg
assert.equal(
  sanitizeEmailAvatarDataUri("data:image/png;base64,bm90LWEtcG5n"),
  "",
  "corrupt PNG payload must be rejected",
);
assert.equal(
  sanitizeEmailAvatarDataUri("data:image/jpeg;base64,bm90LWEtanBlZw=="),
  "",
  "corrupt JPEG payload must be rejected",
);
const fakeValidPng = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0x00, 0x00, 0x00, 0x0d]),
  Buffer.from("IHDR", "ascii"),
  Buffer.alloc(16, 0),
]);
const pngUri = `data:image/png;base64,${fakeValidPng.toString("base64")}`;
assert.equal(
  sanitizeEmailAvatarDataUri(pngUri),
  pngUri,
  "valid PNG magic+IHDR data URI should pass",
);
assert.equal(
  sanitizeEmailAvatarDataUri(pngUri.replace("image/png", "image/jpeg")),
  "",
  "PNG bytes declared as JPEG must be rejected",
);
const fakeValidJpeg = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(24, 0x11),
  Buffer.from([0xff, 0xd9]),
]);
const jpegUri = `data:image/jpeg;base64,${fakeValidJpeg.toString("base64")}`;
assert.equal(
  sanitizeEmailAvatarDataUri(jpegUri),
  jpegUri,
  "valid JPEG SOI+EOI data URI should pass",
);

// Passkey formatter must preserve >4 words and keep mid-string edit caret stable
assert.equal(
  formatPasskeyInput("bobcat crisp preview outline extra"),
  "bobcat-crisp-preview-outline-extra",
  "extra words must not be silently truncated",
);
assert.deepEqual(
  formatPasskeyInputWithCaret("bobcxat-crisp-preview-outline", 5),
  { value: "bobcxat-crisp-preview-outline", caret: 5 },
  "mid-word edit must preserve caret offset",
);
assert.deepEqual(
  formatPasskeyInputWithCaret("bobcat  crisp", 7),
  { value: "bobcat-crisp", caret: 7 },
  "typing space between words must land caret right after the dash",
);

// Legacy exp-less tokens must NOT be misclassified as lifetime
const makeUnsignedJwt = (claims) =>
  `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

assert.deepEqual(
  readContributorTerm(
    makeUnsignedJwt({ tier: "contributor", iat: 1700000000 }),
  ),
  { expiry: null, isLifetime: false },
  "legacy exp-less token without lifetime/voucher must not be marked lifetime",
);
assert.deepEqual(
  readContributorTerm(
    makeUnsignedJwt({ tier: "contributor", lifetime: true, source: "voucher" }),
  ),
  { expiry: null, isLifetime: true },
  "voucher/lifetime token must be recognized as lifetime",
);
const annualTerm = readContributorTerm(
  makeUnsignedJwt({ tier: "contributor", exp: 1800000000 }),
);
assert.equal(annualTerm.isLifetime, false);
assert.equal(annualTerm.expiry?.getTime(), 1800000000 * 1000);

console.log(
  "✓ contributor codes, 4-word passkeys, self-healing storage, pairing parser, audit regressions, and prompt tests passed",
);
