// Guardrail against the 2026-12-16 Passport stall regression:
// 1. Passport modal / card / page must never statically pull DiceBear (~400KB+),
//    so clicking Passport opens immediately and works offline.
// 2. Live-room avatarService must never dynamically import the full
//    `@dicebear/collection` barrel (which disables tree-shaking and balloons
//    `dicebear-avatars` from ~394KB to 2.04MB).
// 3. Service worker must exclude `/splash/`, `/screenshots/`, and `dicebear-avatars`
//    from install precache so first-visit bandwidth isn't flooded.
// 4. `/live/[roomId]` must handle `ziplist-open-contributor` so Passport links
//    inside shared rooms never drop into the void.
// 5. When a client build exists, assert the `dicebear-avatars` chunk stays < 600KB.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

const read = (rel) =>
  readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

// 1. No static `softstack-passport/avatar.js` imports or re-exports in Passport UI surfaces or barrel
const staticAvatarImportRe =
  /^\s*(?:import|export)\s+[\s\S]*?from\s+["'][^"']*avatar\.js["']/m;
for (const file of [
  "src/lib/softstack-passport/index.js",
  "src/lib/components/ui/MembershipCard.svelte",
  "src/lib/components/mainPage/modals/ContributorModal.svelte",
  "src/routes/passport/+page.svelte",
]) {
  assert.ok(
    !staticAvatarImportRe.test(read(file)),
    `${file} must not statically import/re-export avatar.js so DiceBear never blocks Passport open`,
  );
}

// 2. No dynamic full-barrel `@dicebear/collection` import
const avatarServiceSrc = read("src/lib/services/realtime/avatarService.js");
assert.ok(
  !/import\(\s*["']@dicebear\/collection["']\s*\)/.test(avatarServiceSrc),
  "avatarService.js must not dynamically import '@dicebear/collection' (defeats tree-shaking and bundles all 30 styles)",
);

// 3. Service worker excludes heavy static directories + DiceBear from precache
const swSrc = read("src/service-worker.js");
assert.ok(
  swSrc.includes('"/splash/"') || swSrc.includes("'/splash/'"),
  "service-worker.js must exclude /splash/ from PRECACHE_ASSETS",
);
assert.ok(
  swSrc.includes('"/screenshots/"') || swSrc.includes("'/screenshots/'"),
  "service-worker.js must exclude /screenshots/ from PRECACHE_ASSETS",
);
assert.ok(
  swSrc.includes("dicebear-avatars"),
  "service-worker.js must keep dicebear-avatars out of install precache",
);
assert.ok(
  swSrc.includes("ziplist-") && swSrc.includes("previous"),
  "service-worker.js activate must retain one previous cache for open tabs' lazy chunks",
);

// 4. Live room route listens for ziplist-open-contributor
const livePageSrc = read("src/routes/live/[roomId]/+page.svelte");
assert.ok(
  livePageSrc.includes("ziplist-open-contributor"),
  "src/routes/live/[roomId]/+page.svelte must listen for ziplist-open-contributor",
);

// 5. If client build exists, enforce dicebear-avatars size budget (< 600KB raw)
//    and confirm compiled service-worker.js preserves the splash/screenshots filter
const chunksDir = new URL(
  "../.svelte-kit/output/client/_app/immutable/chunks/",
  import.meta.url,
);
let checkedChunk = "skipped (no build output)";
if (existsSync(chunksDir)) {
  const dicebearChunks = readdirSync(chunksDir).filter((f) =>
    /^dicebear-avatars[.-].+\.js$/.test(f),
  );
  for (const name of dicebearChunks) {
    const size = statSync(new URL(name, chunksDir)).size;
    assert.ok(
      size < 600 * 1024,
      `${name} is ${(size / 1024).toFixed(0)}KB (limit 600KB — check @dicebear/collection tree-shaking)`,
    );
    checkedChunk = `${name} (${(size / 1024).toFixed(0)}KB)`;
  }
  const compiledSwUrl = new URL(
    "../.svelte-kit/output/client/service-worker.js",
    import.meta.url,
  );
  if (existsSync(compiledSwUrl)) {
    const compiledSw = readFileSync(compiledSwUrl, "utf8");
    assert.ok(
      compiledSw.includes("/splash/") &&
        compiledSw.includes("/screenshots/") &&
        compiledSw.includes("startsWith"),
      "Compiled service-worker.js lost its /splash/ + /screenshots/ precache filter",
    );
  }
}

console.log(
  `✓ passport bundle & SW guard passed (async avatar, splash excluded, live-room wired, chunk: ${checkedChunk})`,
);
