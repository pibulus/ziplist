<script>
  import { onMount, onDestroy, tick as svelteTick } from "svelte";
  import { fade } from "svelte/transition";
  import { listsStore, getMaxListCount } from "$lib/services/lists/listsStore";
  import { isContributor } from "$lib";
  import { hapticService } from "$lib/services/infrastructure/hapticService";
  import { soundService } from "$lib/services/infrastructure/soundService";
  import {
    savedSharedLists,
    forgetSharedList,
  } from "$lib/services/realtime/savedSharedLists.js";
  import SingleList from "./SingleList.svelte";

  // Subscribe to lists store
  let lists = [];
  let activeListId = null;

  const unsubscribe = listsStore.subscribe((state) => {
    lists = state.lists;
    activeListId = state.activeListId;
  });

  const prefersReducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  // ── Physics ─────────────────────────────────────────────────────────────
  // Hand-rolled because the feel lives in VELOCITY INJECTION and MODES:
  //  - spring mode: damped spring to a card (170/26, react-spring default),
  //    seeded with the finger's release velocity so a flick sails.
  //  - spin mode: a hard flick spins the carousel like a globe — pure
  //    friction decay, wrapping around the ends, ratchet haptic per card —
  //    until it slows enough to catch the nearest card, or a finger lands.
  // The track is CIRCULAR when there are 2+ lists: positions live on an
  // unbounded number line and each card renders at its congruent position
  // nearest the viewport (mod L), so there are no edges to hit.
  // Units: x in % of viewport width (x = -pos*100), v in %/s.
  const STIFFNESS = 170;
  const DAMPING = 26;
  const SETTLE_X = 0.05; // %
  const SETTLE_V = 0.5; // %/s
  const FLICK_VELOCITY = 0.4; // px/ms — commits a one-card flick
  const SPIN_VELOCITY = 1.6; // px/ms — throws the carousel into a spin
  const FRICTION_TAU = 0.8; // s — spin velocity e-folding time (glide length)
  const LAND_SPEED = 180; // %/s — below this, the spin catches a card
  const DISTANCE_COMMIT = 0.3; // fraction of width for slow drags

  let x = 0; // rendered offset (%; unbounded when wrapping)
  let v = 0; // velocity (%/s)
  let targetPos = 0; // resting card on the unbounded line (integer)
  let spinning = false; // friction mode (globe spin) vs spring mode
  let rafId = null;
  let lastTick = 0;
  let lastRatchet = 0; // last whole card position we ticked past mid-spin

  const mod = (n, m) => ((n % m) + m) % m;
  $: L = lists.length;
  $: wraps = L > 1;

  function currentPos() {
    return -x / 100;
  }

  let wrapperEl;

  // Coming off a long list onto a short one used to leave you parked in the
  // dead space below it, having to scroll back up to find the card. Pull the
  // page back to the top of the deck instead — but only ever UPWARD, so a swipe
  // never yanks the page down under someone mid-read.
  function bounceToTop() {
    if (typeof window === "undefined" || !wrapperEl) return;
    requestAnimationFrame(() => {
      const top = wrapperEl.getBoundingClientRect().top + window.scrollY - 12;
      if (window.scrollY <= top) return;
      const still = window.matchMedia?.(
        "(prefers-reduced-motion: reduce)",
      )?.matches;
      window.scrollTo({
        top: Math.max(0, top),
        behavior: still ? "auto" : "smooth",
      });
    });
  }

  function landOn(pos) {
    // Choosing the landing card is the moment of commitment: update the
    // store here so the dots + aria flip while the card settles in.
    targetPos = pos;
    spinning = false;
    const list = lists[mod(pos, L)];
    if (list && list.id !== activeListId) {
      listsStore.setActiveList(list.id);
      hapticService.impact("medium");
      soundService.select();
      bounceToTop();
    }
  }

  function tick(now) {
    const dt = Math.min(32, now - lastTick) / 1000;
    lastTick = now;

    if (spinning) {
      // Globe mode: exponential friction, no destination yet.
      v *= Math.exp(-dt / FRICTION_TAU);
      x += v * dt;

      // Ratchet: a soft tick each time a card boundary flies past — haptic
      // AND audio, like a bike wheel.
      const passed = Math.round(currentPos());
      if (passed !== lastRatchet) {
        lastRatchet = passed;
        hapticService.impact?.("light");
        soundService.ratchet();
      }

      if (Math.abs(v) < LAND_SPEED) {
        // Slow enough to catch one — the next card in the direction of
        // travel (projected slightly ahead so it never reverses to land).
        landOn(Math.round(currentPos() - (v / 100) * 0.15));
      }
      rafId = requestAnimationFrame(tick);
      return;
    }

    const target = -targetPos * 100;
    const a = STIFFNESS * (target - x) - DAMPING * v;
    v += a * dt;
    x += v * dt;
    if (Math.abs(target - x) < SETTLE_X && Math.abs(v) < SETTLE_V) {
      x = target;
      v = 0;
      rafId = null;
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  function startLoop() {
    if (!rafId) {
      lastTick = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  }

  function springTo(pos, initialV = null) {
    targetPos = pos;
    spinning = false;
    if (initialV !== null) v = initialV;
    if (prefersReducedMotion) {
      x = -pos * 100;
      v = 0;
      return;
    }
    startLoop();
  }

  function startSpin(initialV) {
    if (prefersReducedMotion || !wraps) return false;
    spinning = true;
    // Cap the throw (~2.5 revolutions of a 3-list shelf) — keeps monster
    // flicks fun instead of interminable.
    v = Math.max(-2500, Math.min(2500, initialV));
    lastRatchet = Math.round(currentPos());
    startLoop();
    return true;
  }

  function stopFlight() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    spinning = false;
    v = 0;
  }

  // ── Gesture state ───────────────────────────────────────────────────────
  let touchStartX = 0;
  let touchStartY = 0;
  let isSwiping = false;
  let hasDirectionLock = false;
  let isHorizontalSwipe = false;
  let wasMidFlight = false;
  let samples = []; // recent {t, x(px)} for release velocity
  const SAMPLE_WINDOW_MS = 100;
  const SWIPE_IGNORE_SELECTOR =
    'input, textarea, select, a, label, [data-swipe-ignore="true"]';

  let initialized = false;

  // External switches (dot taps, list created/deleted elsewhere): retarget
  // to the nearest congruent copy of that card — never the long way round.
  $: if (L > 0 && activeListId) {
    const index = lists.findIndex((l) => l.id === activeListId);
    if (index !== -1 && !isSwiping && !spinning) {
      if (!initialized) {
        targetPos = index;
        x = -index * 100;
        initialized = true;
      } else if ((wraps ? mod(targetPos, L) : targetPos) !== index) {
        springTo(
          wraps ? index + L * Math.round((targetPos - index) / L) : index,
        );
      }
    }
  }

  function pushSample(px) {
    const now = performance.now();
    samples.push({ t: now, x: px });
    while (samples.length && now - samples[0].t > SAMPLE_WINDOW_MS) {
      samples.shift();
    }
  }

  function releaseVelocity() {
    if (samples.length < 2) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = last.t - first.t;
    return dt > 0 ? (last.x - first.x) / dt : 0;
  }

  function handleTouchStart(e) {
    if (e.target.closest(SWIPE_IGNORE_SELECTOR)) {
      isSwiping = false;
      hasDirectionLock = false;
      isHorizontalSwipe = false;
      return;
    }

    // Interruptible: a finger mid-spin CATCHES the carousel — like putting
    // your finger on a spinning globe.
    wasMidFlight = rafId !== null;
    stopFlight();

    touchStartX = e.changedTouches[0].screenX;
    touchStartY = e.changedTouches[0].screenY;
    samples = [];
    pushSample(touchStartX);
    isSwiping = true;
    hasDirectionLock = false;
    isHorizontalSwipe = false;
  }

  function handleTouchMove(e) {
    if (
      typeof document !== "undefined" &&
      document.body.classList.contains("zl-touch-dragging")
    ) {
      handleTouchCancel();
      return;
    }
    if (!isSwiping) return;
    const touch = e.changedTouches[0];
    const diffX = touch.screenX - touchStartX;
    const diffY = touch.screenY - touchStartY;

    pushSample(touch.screenX);

    if (!hasDirectionLock) {
      if (Math.abs(diffX) < 8 && Math.abs(diffY) < 8) return;

      isHorizontalSwipe = Math.abs(diffX) > Math.abs(diffY) * 1.1;
      hasDirectionLock = true;

      if (!isHorizontalSwipe) {
        isSwiping = false;
        springTo(targetPos);
        return;
      }
    }

    if (!isHorizontalSwipe) return;

    e.preventDefault();

    const screenWidth = window.innerWidth;
    let percentShift = (diffX / screenWidth) * 100;

    // Only a single lonely list has edges — the circular track has none.
    if (!wraps) {
      const over = Math.abs(percentShift);
      percentShift = Math.sign(percentShift) * ((over * 0.5) / (1 + over / 40));
    }

    // Track the finger 1:1; physics take over on release.
    x = -targetPos * 100 + percentShift;
  }

  function handleTouchEnd(e) {
    if (
      typeof document !== "undefined" &&
      document.body.classList.contains("zl-touch-dragging")
    ) {
      handleTouchCancel();
      return;
    }
    if (!isSwiping && !isHorizontalSwipe) return;

    const endX = e.changedTouches[0].screenX;
    pushSample(endX);
    isSwiping = false;
    const handledSwipe = isHorizontalSwipe;
    hasDirectionLock = false;
    isHorizontalSwipe = false;

    if (!handledSwipe) {
      // A plain tap that caught a mid-flight carousel: land on the nearest
      // card — finger on the globe.
      if (wasMidFlight) {
        wasMidFlight = false;
        landOn(Math.round(currentPos()));
        startLoop();
      }
      return;
    }
    wasMidFlight = false;

    const screenWidth = window.innerWidth;
    const diffPx = endX - touchStartX;
    const velPxMs = releaseVelocity();
    const velPctS = (velPxMs / screenWidth) * 100 * 1000;

    // A real throw spins the globe.
    if (Math.abs(velPxMs) > SPIN_VELOCITY && startSpin(velPctS)) return;

    let next = targetPos;
    if (Math.abs(velPxMs) > FLICK_VELOCITY) {
      next = targetPos + (velPxMs < 0 ? 1 : -1);
    } else if (Math.abs(diffPx) > screenWidth * DISTANCE_COMMIT) {
      next = targetPos + (diffPx < 0 ? 1 : -1);
    }
    if (!wraps) next = Math.max(0, Math.min(L - 1, next));

    if (next !== targetPos) {
      landOn(next);
    }
    springTo(next, velPctS);
  }

  function handleTouchCancel() {
    isSwiping = false;
    hasDirectionLock = false;
    isHorizontalSwipe = false;
    wasMidFlight = false;
    springTo(targetPos);
  }

  function setActiveList(index) {
    if (index >= 0 && index < L) {
      const pos = wraps
        ? index + L * Math.round((targetPos - index) / L)
        : index;
      landOn(pos);
      springTo(pos);
    }
  }

  /* 12 is the ceiling for a contributor — there is nothing left to sell, so
     the "+" goes away rather than inviting a tap that answers with a sales
     modal for something already owned. A free list at 3 keeps its "+": that
     cap IS the upgrade path, and Extras is the honest answer to it. */
  $: atHardCap = $isContributor && lists.length >= getMaxListCount();

  function handleAddNewList() {
    const result = listsStore.addList();
    if (result.ok) {
      soundService.add({ force: true });
      hapticService.impact("medium");
      stopFlight();
      const nextL = lists.length;
      const nextWraps = nextL > 1;
      const targetIndex = Math.max(0, nextL - 1);
      const pos = nextWraps
        ? targetIndex + nextL * Math.round((targetPos - targetIndex) / nextL)
        : targetIndex;
      springTo(pos);
      bounceToTop();
    } else {
      soundService.locked({ force: true });
      hapticService.impact("light");
      if (result.reason === "max-lists") {
        window.dispatchEvent(
          new CustomEvent("ziplist-open-contributor", {
            detail: { reason: "max-lists" },
          }),
        );
      }
    }
  }

  // Step one list in either direction, wrapping around the circular track.
  // Shared by the keyboard arrows and the on-screen arrow buttons.
  function stepList(direction) {
    if (!wraps) return;
    setActiveList(mod(targetPos + direction, L));
  }

  // Where each card renders: its congruent position nearest the viewport.
  // (With one list this is just the identity.)
  function slideX(i, xNow) {
    const p = i * 100 + xNow;
    if (!wraps) return p;
    const strip = L * 100;
    return p - strip * Math.round(p / strip);
  }

  // Micro-tilt: cards lean into the throw (capped ~1.3°) and stand upright
  // as the physics calm — tilt just reads velocity.
  $: tilt = prefersReducedMotion ? 0 : Math.max(-1.3, Math.min(1.3, v * 0.004));
  function handleGlobalKeydown(e) {
    if (e.key === "Escape" && sharedPopoverOpen) {
      if (e.target?.closest?.("input, textarea")) return;
      e.preventDefault();
      closeSharedPopover();
      sharedTriggerEl?.focus?.();
      return;
    }
    if (!wraps) return;
    if (
      e.target.tagName === "INPUT" ||
      e.target.tagName === "TEXTAREA" ||
      e.target.isContentEditable
    )
      return;
    if (e.key === "ArrowLeft") {
      stepList(-1);
    } else if (e.key === "ArrowRight") {
      stepList(1);
    }
  }

  let dotsEl;
  let sharedPopoverOpen = false;
  let sharedTriggerEl = null;
  let sharedPopoverEl = null;
  let sharedPopoverPos = { top: 0, left: 0 };
  let isNarrowViewport = false;

  $: useSharedPopover =
    $savedSharedLists.length > 2 ||
    (isNarrowViewport && $savedSharedLists.length >= 2);
  $: if (
    (!useSharedPopover || $savedSharedLists.length === 0) &&
    sharedPopoverOpen
  ) {
    closeSharedPopover();
  }

  function closeSharedPopover() {
    sharedPopoverOpen = false;
    if (sharedPopoverEl && typeof sharedPopoverEl.hidePopover === "function") {
      try {
        sharedPopoverEl.hidePopover();
      } catch {
        // Already hidden
      }
    }
  }

  async function toggleSharedPopover() {
    if (sharedPopoverOpen) {
      closeSharedPopover();
      soundService.select();
      return;
    }

    if (sharedTriggerEl && typeof window !== "undefined") {
      const rect = sharedTriggerEl.getBoundingClientRect();
      const popWidth = 236;
      const centerLeft = rect.left + rect.width / 2 - popWidth / 2;
      const clampedLeft = Math.max(
        12,
        Math.min(centerLeft, window.innerWidth - popWidth - 12),
      );
      sharedPopoverPos = {
        top: Math.min(rect.bottom + 8, window.innerHeight - 220),
        left: clampedLeft,
      };
    }

    sharedPopoverOpen = true;
    soundService.select();
    await svelteTick();

    if (sharedPopoverEl && typeof sharedPopoverEl.showPopover === "function") {
      try {
        sharedPopoverEl.showPopover();
      } catch {
        // Already open or unsupported
      }
    }
  }

  function handleSharedOutsidePointerDown(event) {
    if (!sharedPopoverOpen) return;
    if (
      sharedPopoverEl?.contains(event.target) ||
      sharedTriggerEl?.contains(event.target)
    ) {
      return;
    }
    closeSharedPopover();
  }

  function handleSharedPopoverFocusOut(event) {
    if (!sharedPopoverOpen) return;
    const nextTarget = event.relatedTarget;
    if (
      nextTarget &&
      (sharedPopoverEl?.contains(nextTarget) ||
        sharedTriggerEl?.contains(nextTarget))
    ) {
      return;
    }
    closeSharedPopover();
  }

  function handleSharedViewportChange() {
    if (typeof window !== "undefined") {
      isNarrowViewport = window.innerWidth <= 520;
    }
    if (sharedPopoverOpen) closeSharedPopover();
  }

  onMount(() => {
    if (typeof window !== "undefined") {
      isNarrowViewport = window.innerWidth <= 520;
      window.addEventListener("pointerdown", handleSharedOutsidePointerDown);
      window.addEventListener("resize", handleSharedViewportChange);
      window.addEventListener("scroll", handleSharedViewportChange, true);
    }
  });

  $: if (dotsEl && activeListId) {
    requestAnimationFrame(() => {
      dotsEl
        ?.querySelector(".dot.active")
        ?.scrollIntoView({ inline: "center", block: "nearest" });
    });
  }

  onDestroy(() => {
    stopFlight();
    unsubscribe();
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerdown", handleSharedOutsidePointerDown);
      window.removeEventListener("resize", handleSharedViewportChange);
      window.removeEventListener("scroll", handleSharedViewportChange, true);
    }
  });
</script>

<svelte:window on:keydown={handleGlobalKeydown} />

<!-- The container intercepts mouse down to cancel momentum, but delegates
     the drag entirely to touch. A mouse drag implies text selection. -->
<div
  class="swipe-container"
  role="region"
  aria-label="Swipe between lists"
  on:touchstart={handleTouchStart}
  on:touchmove={handleTouchMove}
  on:touchend={handleTouchEnd}
  on:touchcancel={handleTouchCancel}
>
  <!-- List picker: arrows + colour dots + add list button, always visible up top so you never
       have to scroll past a long list to switch. -->
  <div class="list-nav" role="navigation" aria-label="List picker">
    {#if wraps}
      <button
        type="button"
        class="nav-arrow"
        on:click={() => stepList(-1)}
        aria-label="Previous list"
      >
        <svg
          width="20"
          height="20"
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="m15 18-6-6 6-6"></path>
        </svg>
      </button>
    {/if}
    <div class="pagination-dots" bind:this={dotsEl}>
      {#if lists.length === 0}
        <span
          class="dot is-boot-dot active"
          style="--dot-primary: #62c9e8; --dot-accent: #93dcf0"
          aria-hidden="true"
        ></span>
      {/if}
      {#each lists as list, i}
        <button
          type="button"
          class="dot"
          class:active={list.id === activeListId}
          style="--dot-primary: {list.primaryColor}; --dot-accent: {list.accentColor}; --dot-glow: {list.glowColor}"
          on:click={() => setActiveList(i)}
          aria-label="Switch to {list.name}"
          aria-current={list.id === activeListId ? "true" : undefined}
          aria-controls="list-slide-{list.id}"
        ></button>
      {/each}
      {#if !atHardCap}
        <button
          type="button"
          class="nav-add-list"
          on:click={handleAddNewList}
          title="Add a new list"
          aria-label="Add a new list"
        >
          +
        </button>
      {/if}
    </div>
    {#if wraps}
      <button
        type="button"
        class="nav-arrow"
        on:click={() => stepList(1)}
        aria-label="Next list"
      >
        <svg
          width="20"
          height="20"
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="m9 18 6-6-6-6"></path>
        </svg>
      </button>
    {/if}

    {#if $savedSharedLists.length > 0}
      <span class="dock-divider" aria-hidden="true"></span>
      {#if useSharedPopover}
        <button
          bind:this={sharedTriggerEl}
          type="button"
          class="dock-shared-trigger"
          class:is-open={sharedPopoverOpen}
          aria-expanded={sharedPopoverOpen}
          aria-haspopup="menu"
          on:click={toggleSharedPopover}
        >
          <span
            class="dock-shared-ring"
            style={`--shared-color: ${$savedSharedLists[0]?.color || "#62c9e8"}`}
            aria-hidden="true"
          ></span>
          <span>Shared · {$savedSharedLists.length}</span>
          <span class="dock-shared-caret" aria-hidden="true">▾</span>
        </button>
      {:else}
        <div class="dock-shared-inline" aria-label="Shared with me">
          {#each $savedSharedLists as entry (entry.roomId)}
            <div
              class="dock-shared-pill"
              style={`--shared-color: ${entry.color || "#62c9e8"}`}
            >
              <a
                href={`/live/${encodeURIComponent(entry.roomId)}`}
                class="dock-shared-link"
                title={`Open shared list "${entry.name}"`}
              >
                <span class="dock-shared-ring" aria-hidden="true"></span>
                <span class="dock-shared-name">{entry.name}</span>
              </a>
              <button
                type="button"
                class="dock-shared-remove"
                on:click={() => {
                  forgetSharedList(entry.roomId);
                  soundService.select();
                }}
                aria-label={`Remove ${entry.name} from shared lists`}
                title="Remove shared list"
              >
                ×
              </button>
            </div>
          {/each}
        </div>
      {/if}
    {/if}
  </div>

  {#if sharedPopoverOpen && $savedSharedLists.length > 0}
    <div
      bind:this={sharedPopoverEl}
      popover="manual"
      class="dock-shared-popover"
      role="menu"
      aria-label="Shared with me"
      style="top: {sharedPopoverPos.top}px; left: {sharedPopoverPos.left}px;"
      on:focusout={handleSharedPopoverFocusOut}
      transition:fade={{ duration: 130 }}
    >
      <div class="dock-shared-popover-title">Shared with me</div>
      {#each $savedSharedLists as entry (entry.roomId)}
        <div
          class="dock-shared-popover-row"
          style={`--shared-color: ${entry.color || "#62c9e8"}`}
        >
          <a
            href={`/live/${encodeURIComponent(entry.roomId)}`}
            role="menuitem"
            class="dock-shared-popover-link"
            on:click={closeSharedPopover}
          >
            <span class="dock-shared-ring" aria-hidden="true"></span>
            <span class="dock-shared-name">{entry.name}</span>
          </a>
          <button
            type="button"
            class="dock-shared-popover-remove"
            on:click={() => {
              forgetSharedList(entry.roomId);
              soundService.select();
            }}
            aria-label={`Remove ${entry.name}`}
            title="Remove shared list"
          >
            ×
          </button>
        </div>
      {/each}
    </div>
  {/if}

  <div class="lists-wrapper" bind:this={wrapperEl} style="--tilt: {tilt}deg;">
    {#if lists.length === 0}
      <div
        class="list-slide active"
        style="--list-primary: #62c9e8; --list-accent: #93dcf0; --sx: 0%; --away: 0"
        aria-hidden="true"
      >
        <div class="list-content-wrapper">
          <div class="zl-card-boot-shell">
            <div class="zl-boot-header">
              <span class="zl-boot-dot"></span>
              <span class="zl-boot-line"></span>
            </div>
            <div class="zl-boot-rows">
              <div class="zl-boot-row"></div>
              <div class="zl-boot-row"></div>
              <div class="zl-boot-row is-short"></div>
            </div>
          </div>
        </div>
      </div>
    {/if}
    {#each lists as list, i (list.id)}
      {@const sx = slideX(i, x)}
      {@const isMovingDeck = isSwiping || spinning || rafId !== null}
      {@const shouldMount =
        list.id === activeListId ||
        Math.abs(sx) <= 100 ||
        (isMovingDeck && Math.abs(sx) <= 150)}
      <div
        id="list-slide-{list.id}"
        class="list-slide"
        class:active={list.id === activeListId}
        class:parked={Math.abs(sx) >= 100}
        class:is-flighting={isMovingDeck}
        inert={list.id !== activeListId}
        aria-hidden={list.id !== activeListId}
        style="--list-primary: {list.primaryColor}; --list-accent: {list.accentColor}; --sx: {sx}%; --away: {Math.min(
          1,
          Math.abs(sx) / 100,
        )}"
      >
        <div class="list-content-wrapper">
          {#if shouldMount}
            <SingleList listId={list.id} />
          {:else}
            <div class="zl-card-parked-shell" aria-hidden="true"></div>
          {/if}
        </div>
      </div>
    {/each}
  </div>
</div>

<style>
  .swipe-container {
    width: 100%;
    max-width: 100%;
    overflow-x: clip;
    /* The card's hard shadow sits 12px right of its border box in chunky
       mode, but the clip boundary used to land on the slide's 4px padding
       edge — slicing the right-hand shadow off and making a perfectly
       centred card read as off-centre. Push the clip boundary out past the
       shadow (keep this >= --zl-card-box-shadow's offset). Paint-only: it
       never adds scrollable width, and the off-screen slides park ~358px
       away, so nothing else leaks through. */
    overflow-clip-margin: 16px;
    overflow-y: visible;
    position: relative;
    display: flex;
    flex-direction: column;
    touch-action: pan-y pinch-zoom;
  }

  /* All slides stack in one grid cell and place themselves via --sx (their
     wrapped position on the circular track) — the wrapper itself no longer
     translates, which is what lets the ends join up seamlessly. */
  .lists-wrapper {
    display: grid;
    align-items: start;
    grid-template-columns: minmax(0, 1fr);
    width: 100%;
    max-width: 100%;
    min-width: 0;
  }

  .list-slide {
    grid-area: 1 / 1;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    /* The chunky theme's hard shadow is 14px of solid ink on the RIGHT only,
       so a perfectly centred card reads shoved-left — the card is centred but
       its visual mass isn't. Reserving the shadow's width here narrows the
       centring box, which moves the card left by half the offset and puts
       card+shadow dead centre. Non-chunky themes define no --zl-card-shadow-x,
       so this collapses to the original 4px and nothing moves. */
    padding: 0 calc(4px + var(--zl-card-shadow-x, 0px)) 0 4px;
    box-sizing: border-box;
    opacity: calc(1 - 0.6 * var(--away, 1));
    transform: translateX(var(--sx, 0%)) scale(calc(1 - 0.05 * var(--away, 1)))
      rotate(var(--tilt, 0deg));
    contain: layout paint style;
    pointer-events: none;
  }

  .list-slide.is-flighting {
    will-change: transform;
  }

  .list-slide.active {
    pointer-events: auto;
  }

  /* Inactive slides freeze ALL child animations (including ::before/::after pulses & badges) */
  .list-slide:not(.active) :global(*),
  .list-slide:not(.active) :global(*::before),
  .list-slide:not(.active) :global(*::after) {
    animation-play-state: paused !important;
  }

  /* Perf: a slide parked at |sx| >= 100 is fully off-screen (translate one
     full width + the 0.95 scale pulls its near edge past the viewport).
     visibility: hidden lets the compositor skip painting it entirely, and
     collapsing its height prevents a 30-item neighbor list from stretching the
     shared grid cell when viewing a short list. */
  .list-slide.parked {
    visibility: hidden;
    height: 0;
    overflow: hidden;
  }

  @media (prefers-reduced-motion: reduce) {
    .list-slide {
      transform: translateX(var(--sx, 0%));
    }
  }

  .list-content-wrapper {
    width: 100%;
    max-width: 600px; /* Match SingleList max-width */
    min-width: 0;
    margin: 0 auto;
    height: 100%;
  }

  .zl-card-parked-shell {
    width: 100%;
    height: 0;
    pointer-events: none;
  }

  /* Calm Soft Neo-Toybrut paper shell rendered during SSR before localStorage
     hydrates — prevents a naked "+" button floating in empty air and eliminates
     the card pop-in jump on load. */
  .zl-card-boot-shell {
    box-sizing: border-box;
    width: 100%;
    max-width: min(540px, calc(100vw - 2rem));
    min-height: 290px;
    margin: 1rem auto 2rem;
    padding: 1.35rem;
    border-radius: var(--zl-card-border-radius, 28px);
    border: var(--zl-card-border-width, 3px) solid
      var(--zl-card-border-color, #1e1714);
    background-color: var(--zl-card-bg-gradient-color-start, #fff9f0);
    box-shadow:
      inset 0 10px 0 0 var(--list-primary, #62c9e8),
      var(--zl-card-box-shadow, 8px 8px 0 #1e1714);
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .zl-boot-header {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 44px;
    padding-bottom: 0.75rem;
    border-bottom: 2px solid rgba(30, 23, 20, 0.1);
  }

  .zl-boot-dot {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: #62c9e8;
    border: 2px solid rgba(30, 23, 20, 0.75);
    flex-shrink: 0;
  }

  .zl-boot-line {
    width: 5rem;
    height: 0.7rem;
    border-radius: 999px;
    background: rgba(30, 23, 20, 0.08);
  }

  .zl-boot-rows {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
  }

  .zl-boot-row {
    height: 52px;
    border-radius: 18px;
    border: 2px solid rgba(30, 23, 20, 0.08);
    background: rgba(255, 254, 247, 0.65);
  }

  .zl-boot-row.is-short {
    width: 82%;
  }

  @media (max-width: 480px) {
    .zl-card-boot-shell {
      max-width: 100%;
      min-height: 250px;
      margin-top: 0.25rem;
      margin-bottom: 0.35rem;
      padding: 0.75rem 0.65rem 0.95rem;
      border-radius: 18px;
    }

    .zl-boot-row {
      height: 48px;
      border-radius: 14px;
    }
  }

  .pagination-dots {
    display: flex;
    align-items: center;
    justify-content: safe center;
    gap: 2px;
    margin: 0;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
    max-width: calc(100vw - 110px);
  }
  .pagination-dots::-webkit-scrollbar {
    display: none;
  }

  .list-nav {
    position: sticky;
    top: max(env(safe-area-inset-top), 0.35rem);
    z-index: 35;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.2rem;
    margin: 0 auto 0.4rem;
    padding: 0 0.25rem;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--zl-card-bg, #fffef7) 96%, transparent);
  }

  @media (pointer: fine) {
    .list-nav {
      background: color-mix(
        in srgb,
        var(--zl-card-bg, #fffef7) 88%,
        transparent
      );
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
    }
  }

  .nav-arrow {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    min-width: 44px;
    min-height: 44px;
    border-radius: 50%;
    border: 0;
    background: transparent;
    color: var(--zl-text-color-secondary, #666);
    cursor: pointer;
    flex-shrink: 0;
    transition: all 0.25s ease;
  }

  .nav-arrow svg {
    width: 20px;
    height: 20px;
  }

  .nav-arrow:hover {
    color: var(--zl-text-color-primary, #444);
    background: rgba(var(--zl-primary-color-rgb, 255, 176, 0), 0.12);
    transform: scale(1.08);
  }

  .nav-arrow:focus-visible {
    color: var(--zl-text-color-primary, #444);
    background: rgba(var(--zl-primary-color-rgb, 255, 176, 0), 0.16);
    outline: 2.5px solid #1e1714;
    outline-offset: 2px;
    transform: scale(1.08);
  }

  .nav-arrow:active {
    transform: scale(0.9);
    transition-duration: 80ms;
  }

  .dot {
    width: 44px;
    height: 44px;
    min-width: 26px;
    min-height: 44px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    border: 0;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: all 0.3s ease;
  }

  .dot::before {
    content: "";
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background-color: var(--dot-accent);
    opacity: 0.6;
    transition: all 0.22s linear(0, 0.5 15%, 1.15 40%, 0.97 65%, 1);
  }

  .dot.active {
    transform: none;
  }

  .dot.active::before {
    transform: scale(1.4);
    background-color: var(--dot-primary);
    opacity: 1;
    border: 2px solid #1e1714;
    box-shadow:
      2px 2px 0 #1e1714,
      /* The glow used to be a frozen rgba baked into each list preset, so it
         said the same thing under every vibe — an amber theme with a mint
         list glowed mint at nothing. Mixing the list's own colour toward the
         active theme primary keeps each list identifiable while letting the
         whole deck shift when the vibe does. */
      0 0 10px
        color-mix(
          in oklab,
          var(--dot-primary) 65%,
          var(--zl-primary-color, var(--dot-primary))
        );
  }

  .dot:hover:not(.active)::before {
    opacity: 0.7;
    transform: scale(1.2);
  }

  /* This "+" and the "+ Add item" at the foot of the list were the same
     glyph at two different scopes, and only the other one was labelled — so
     it read as the same button twice. It can't carry a text label at 30px in
     a nav row, so it borrows meaning from what it sits next to instead: the
     colour dots ARE the lists, and this is now visibly the next empty slot in
     that row — dashed, unfilled, waiting. Dashed already means "something
     goes in here" everywhere else in this app (draft row, sync phrase, paste
     button, the pull-to-add ghost), so it costs nothing to learn. */
  .nav-add-list {
    width: 44px;
    height: 44px;
    min-width: 44px;
    min-height: 44px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    border: 0;
    color: #1e1714;
    cursor: pointer;
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-family: "Space Mono", monospace;
    font-size: 1.1rem;
    font-weight: 900;
    line-height: 1;
    margin-left: 0.15rem;
    align-self: center;
    transition: transform 0.22s cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .nav-add-list::before {
    content: "";
    position: absolute;
    width: 30px;
    height: 30px;
    border-radius: 50%;
    border: 2px dashed rgba(30, 23, 20, 0.35);
    box-shadow: 1px 1px 0 rgba(30, 23, 20, 0.15);
    transition: all 0.22s cubic-bezier(0.34, 1.56, 0.64, 1);
    pointer-events: none;
  }

  .nav-add-list:hover {
    transform: scale(1.12) rotate(90deg);
  }

  .nav-add-list:focus-visible {
    transform: scale(1.12) rotate(90deg);
    outline: 2.5px solid #1e1714;
    outline-offset: 2px;
  }

  .nav-add-list:hover::before,
  .nav-add-list:focus-visible::before {
    background: #fffdf5;
    border-color: #1e1714;
    box-shadow: 2px 2px 0 #1e1714;
  }

  .nav-add-list:active {
    transform: scale(0.88);
  }

  /* ── Integrated Shared-with-me controls inside the centered dock ─────── */
  .dock-divider {
    width: 1.5px;
    height: 18px;
    margin: 0 0.25rem;
    border-radius: 999px;
    background: rgba(30, 23, 20, 0.2);
    flex-shrink: 0;
  }

  .dock-shared-inline {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    min-width: 0;
    padding-right: 0.2rem;
  }

  .dock-shared-pill {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    max-width: 138px;
    height: 34px;
    border: 2px solid #1e1714;
    border-radius: 9999px;
    background: #fffef7;
    color: #1e1714;
    box-shadow: 1.5px 1.5px 0 #1e1714;
    font-family: "Space Mono", monospace;
    font-size: 0.74rem;
    font-weight: 800;
    transition:
      transform 0.15s cubic-bezier(0.34, 1.56, 0.64, 1),
      box-shadow 0.15s ease,
      background-color 0.15s ease;
  }

  .dock-shared-pill:hover {
    background: #fbf1e4;
    transform: translateY(-1px);
    box-shadow: 2.5px 2.5px 0 #1e1714;
  }

  .dock-shared-link {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
    height: 100%;
    padding: 0 0.2rem 0 0.55rem;
    color: inherit;
    text-decoration: none;
    white-space: nowrap;
  }

  .dock-shared-ring {
    width: 9px;
    height: 9px;
    flex-shrink: 0;
    border-radius: 9999px;
    background: var(--shared-color, #62c9e8);
    border: 1.5px solid #1e1714;
    box-shadow: 0 0 0 2px
      color-mix(in srgb, var(--shared-color, #62c9e8) 32%, transparent);
  }

  .dock-shared-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .dock-shared-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    margin-right: 2px;
    flex-shrink: 0;
    border: 0;
    border-radius: 9999px;
    background: transparent;
    color: #3a2f2a;
    font-size: 0.95rem;
    font-weight: 900;
    line-height: 1;
    cursor: pointer;
    transition:
      background-color 0.14s ease,
      color 0.14s ease,
      transform 0.14s ease;
  }

  .dock-shared-remove:hover,
  .dock-shared-remove:focus-visible {
    background: color-mix(in srgb, #ff8a7a 28%, #fffef7);
    color: #1e1714;
    outline: none;
  }

  .dock-shared-trigger {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    height: 34px;
    padding: 0 0.65rem 0 0.55rem;
    margin-right: 0.2rem;
    border: 2px solid #1e1714;
    border-radius: 9999px;
    background: #fffef7;
    color: #1e1714;
    box-shadow: 1.5px 1.5px 0 #1e1714;
    font-family: "Space Mono", monospace;
    font-size: 0.74rem;
    font-weight: 800;
    white-space: nowrap;
    cursor: pointer;
    transition:
      transform 0.15s cubic-bezier(0.34, 1.56, 0.64, 1),
      box-shadow 0.15s ease,
      background-color 0.15s ease;
  }

  .dock-shared-trigger:hover,
  .dock-shared-trigger.is-open {
    background: #fbf1e4;
    transform: translateY(-1px);
    box-shadow: 2.5px 2.5px 0 #1e1714;
  }

  .dock-shared-caret {
    font-size: 0.72rem;
    line-height: 1;
    transition: transform 0.16s ease;
  }

  .dock-shared-trigger.is-open .dock-shared-caret {
    transform: rotate(180deg);
  }

  .dock-shared-popover {
    margin: 0;
    inset: auto;
    position: fixed;
    z-index: 9999;
    width: 14.75rem;
    padding: 0.45rem;
    border: 2px solid #1e1714;
    border-radius: 1.1rem;
    background: #fffef7;
    color: #1e1714;
    box-shadow: 3.5px 3.5px 0 #1e1714;
    font-family: "Space Mono", monospace;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .dock-shared-popover-title {
    padding: 0.2rem 0.55rem 0.3rem;
    font-size: 0.66rem;
    font-weight: 900;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #5c514a;
  }

  .dock-shared-popover-row {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    border-radius: 0.75rem;
    transition: background-color 0.12s ease;
  }

  .dock-shared-popover-row:hover {
    background: #fbf1e4;
  }

  .dock-shared-popover-link {
    flex: 1;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 40px;
    padding: 0.35rem 0.4rem 0.35rem 0.55rem;
    color: #1e1714;
    font-size: 0.8rem;
    font-weight: 800;
    text-decoration: none;
  }

  .dock-shared-popover-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    border: 0;
    border-radius: 9999px;
    background: transparent;
    color: #5c514a;
    font-size: 1rem;
    font-weight: 900;
    cursor: pointer;
  }

  .dock-shared-popover-remove:hover,
  .dock-shared-popover-remove:focus-visible {
    background: color-mix(in srgb, #ff8a7a 28%, #fffef7);
    color: #1e1714;
    outline: none;
  }

  @media (max-width: 520px) {
    .list-nav {
      max-width: calc(100vw - 1rem);
      gap: 0.08rem;
      padding: 0 0.2rem;
    }

    .nav-arrow {
      width: 32px;
      min-width: 32px;
    }

    .dot {
      width: 32px;
      min-width: 24px;
    }

    .nav-add-list {
      width: 34px;
      min-width: 34px;
      margin-left: 0.05rem;
    }

    .dock-divider {
      margin: 0 0.2rem;
    }

    .dock-shared-trigger {
      flex-shrink: 0;
      height: 32px;
      padding: 0 0.52rem 0 0.45rem;
      margin-right: 0.1rem;
      font-size: 0.7rem;
      gap: 0.28rem;
    }

    .dock-shared-pill {
      max-width: 112px;
      height: 32px;
      font-size: 0.7rem;
    }
  }
</style>
