# ZipList PWA

ZipList is installable and local-first. The PWA layer should make the installed
app feel reliable without making the browser code clever.

## Current Behavior

- `static/manifest.json` defines the installable app shell and shortcuts.
- `src/service-worker.js` precaches app assets plus `/`, keeps API / import /
  `/j/` / `/live/` / `/passport` / `/u/` / `/contributor` routes and sensitive
  query keys out of the cache, falls back to retained caches on stale chunk
  404s, and serves cached pages while offline. `serviceWorkerUpdates.js` nudges
  installed PWAs to check for a new build and reloads on `controllerchange`.
- `pwaService` owns install-prompt state, standalone/mobile detection, persistent
  storage requests, and installed-device setup completion.
- `PwaInstallPrompt.svelte` is the post-use install nudge for browsers that can
  install the app.
- `PwaDeviceSetup.svelte` appears only inside an installed mobile PWA when setup
  is incomplete. One tap primes microphone permission and asks for persistent
  storage. (The local Whisper fallback was removed 2026-07-31; voice goes to
  `/api/gemini`.)
- `wakeLockService` requests Screen Wake Lock while recording and releases it
  when recording stops, errors, or tears down. Unsupported browsers silently skip
  it.
- `PermissionError.svelte` uses iPhone/Android-specific recovery copy when the
  microphone is blocked.

## Design Rules

- Keep PWA browser APIs in `src/lib/services/pwa/`.
- Keep setup UI small and contextual. It should not become onboarding.
- Keep third-party / model downloads out of the service worker app cache.
- Treat install, permission, and persistent storage as optional upgrades.
  ZipList should still work as a normal web app when any one of them is
  unavailable.
- Test recording on real iPhone Safari and installed iOS PWA before claiming the
  PWA path is production-ready.

## Real-Device Checklist

- Add to Home Screen from iPhone Safari.
- Open the installed app and run the PWA setup pill.
- Deny microphone once, then verify the recovery copy points to iOS settings.
- Record, stop, and immediately record again.
- Let a recording run near the time limit and confirm the screen does not lock on
  browsers that support wake lock.
- Toggle Airplane Mode after setup and confirm the app shell and local lists
  still open.
