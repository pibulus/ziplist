// Fail-open server client for the SoftStack Edge Stamp Ledger.
// Protocol & Web Crypto HMAC logic live in vendored `$lib/softstack-passport/ledger.js`.

import { env } from "$env/dynamic/private";
import { createStampLedgerClient } from "$lib/softstack-passport/ledger.js";
import { getContributorSecret } from "./licenseCrypto.js";

const ledger = createStampLedgerClient({
  app: "ziplist",
  getSecret: getContributorSecret,
  getEnvUrl: () => env.PASSPORT_STAMPS_URL || "",
  isDisabled: () =>
    Boolean(
      process.env.NODE_ENV === "test" ||
        process.env.VITEST ||
        process.env.ZIPLIST_STORAGE_ADAPTER === "memory",
    ),
});

export const grantPassportStamp = ledger.grant;
export const movePassportStamp = ledger.move;
export const movePassportStampDetailed = ledger.moveDetailed;
export const readPassportStamps = ledger.read;
