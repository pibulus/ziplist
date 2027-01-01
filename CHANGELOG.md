# Changelog

## 1.0.0 — The 1-Layer Modular Hierarchy & Resampling Release

Sealed 2027-01-01 (`v1.0.0`). Build archive: `ziplist-v1.0.0-build.tar.gz`
(GitHub release asset).

- **Voice transcription restored (2027-01-01)**: `/api/gemini` now classifies
  401 / `UNAUTHENTICATED` / `ACCESS_TOKEN_TYPE_UNSUPPORTED` as invalid-key and
  rescues quota, invalid-key, and 5xx failures through OpenRouter with
  `reasoning: { effort: "minimal" }` (Gemini 3.x/4.x otherwise burns the output
  budget on hidden thoughts and returns `content: null`).
- **One voice status card**: `recorderUiState` is the single source of truth —
  a cream `VoiceStatusCard` (Try again + ✕) replaces the stacked Dismiss and
  Try again banners; the live-room page now has voice error UI too.
- **Capture & list fixes**: silence auto-stop pauses while the AudioContext is
  not running and measures speech-band bins; no fragmented `MediaRecorder`
  timeslice; walkie-talkie hold release no longer double-toggles the mic;
  re-adding a checked item re-opens it (preserves id, LWW stamps, resets
  sub-items); command takes (clear list / remove last item) count as real
  changes and never re-arm a destructive retry; starter-* items excluded from
  Gemini context; pull-to-add commits at the top of the list.
- **Open Graph cards fixed (2026-09-11)**: `app.html` carried a legacy OG +
  Twitter block pointing at `icons/icon-512x512.png` while PageLayout and the
  live-room route each emit their own pointing at the real 1200x630
  `og-card.png`. Both shipped, so the served HTML declared `og:url` twice
  (with and without trailing slash), `twitter:card` twice (`summary` AND
  `summary_large_image`), and `og:image:width`/`height` twice — 512x512
  landing in the document _before_ the only real `og:image`. Messenger
  rendered no card rather than guess. The legacy block is gone; every
  shareable route already emitted a complete one of its own.
- **Pull-down-to-add**: tug the top of a list and a ghost of the draft row
  grows out from behind the top edge; release past the detent and the real
  draft row opens focused. Only arms when the page has nothing left to
  scroll, and its direction lock is the exact mirror of the carousel's, so
  no diagonal is ever both a swipe and a pull — asserted at every degree in
  `scripts/check-pull-to-add.mjs`.
- **RiffRap Pastel Waterfall**: Restored rich saturated gradient cards with 12:1 WCAG AAA text contrast.
- **Fluid 1:1 Touch Drag & Drop**: Eliminated touch delta offsets and dedicated 40px touch targets for grab handles.
- **Zero-Jump Inline Editing**: Replaced edit modal sheets with in-place zero-pixel shift editing.
- **`## Section` Headers & `##` Divider Bars**: Type `## Category` for uppercase headers, or `##` / `---` for movable divider bars.
- **`→ Portals`**: Type `→ Target` to link lists with spring carousel navigation and on-demand list minting.
- **Interactive `#Tags` & Resampling**: In-place filtering by tag and 1-tap `[ ✂️ Resample to new list ]` extraction.
- **Coherent Self-Consolidating Tag Engine**: Local singular/plural stemming (`cohereTag`) + memory-aware Gemini prompts.
- **Magic AI List Import**: Unstructured text paste extraction via Gemini.
- **Zero-Glitch Initial Carousel Mount**: Instant snap on mount without phantom slide animations.
- **Playable Starter Cartridge**: 3-item interactive manual pre-filled on first install.

## 0.9.0 — Security & correctness hardening

- **CSP headers**: full Content-Security-Policy with `frame-ancestors 'none'`,
  `object-src 'none'`, and PartyKit `connect-src` scoping.
- **Rate limiter**: eviction cap + background sweep so a flood of unique IPs
  can't grow the bucket map unboundedly.
- **PartyKit room**: SHA-256 password hashing at rest, timing-safe comparison,
  and legacy plaintext upgrade path. `ITEM_FOCUS` now returns null on bad
  input instead of emitting garbage.
- **Contributor tokens**: single `CONTRIBUTOR_LICENSE_SECRET` source, 32-char
  minimum enforced, no silent fallback to unrelated secrets.
- **Square webhook**: `createLicenseForCheckout` failure no longer surfaces as
  a 500 to Square — caught, logged, payment stays marked paid.
- **Import/share**: item text length capped at `MAX_ITEM_TEXT_LENGTH` (140).
- **Response parser**: `$`-sequence replacement in prompt templates fixed
  (replacer function, not direct string replace).
- **Live protocol**: `sanitizeLiveListData` builds fresh object literals
  (verified prototype-pollution safe). Completion-matching dual-guard prevents
  false positives.

## 0.8.0 — Live sharing & completion detection

- PartyKit live list collaboration with full-list snapshots and ephemeral
  presence.
- Voice completion detection — Gemini can mark existing items as done when
  the speaker indicates completion.
- Whisper Tiny local model integration with privacy mode and Gemini fallback.
- Contributor checkout flow via Square.
- PWA install flow, wake lock, and device-setup pill.
- Five themes (focus, chill, zen, nocturne, neo) + Chunky Mode overlay.
- Canvas confetti celebrations on list completion.
