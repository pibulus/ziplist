<script>
  import { onMount } from "svelte";
  import { createEventDispatcher } from "svelte";
  import { AppSuffix, Mascot } from "$lib/components/ui";
  import { hapticService } from "$lib/services/infrastructure/hapticService";
  import {
    isRecording,
    isTranscribing,
  } from "$lib/services/infrastructure/stores.js";

  const dispatch = createEventDispatcher();

  // Component props
  export let title = "ZipList";
  export let subtitle =
    "Zip up a list, lickety-split.\nOne shopping list. Two ends of the supermarket.";

  // AppSuffix configuration
  export let showAppSuffix = true;

  $: titleCharacters = Array.from(title);

  function handleDudeClick() {
    hapticService.impact("medium");
    dispatch("toggleRecording");
  }

  // The dude hops when a recording actually becomes items. MainContainer is
  // the only place that knows whether anything landed, so it says so.
  let celebrating = false;
  let celebrateTimer = null;

  function handleTranscriptionLanded() {
    if (celebrateTimer) clearTimeout(celebrateTimer);
    celebrating = false;
    // One frame off before re-arming, or a second landing in a row would not
    // restart the animation.
    requestAnimationFrame(() => {
      celebrating = true;
      celebrateTimer = setTimeout(() => {
        celebrating = false;
        celebrateTimer = null;
      }, 900);
    });
  }

  onMount(() => {
    // Set up animation sequence timing (for title/subtitle)
    const titleTimer = setTimeout(() => {
      dispatch("titleAnimationComplete");
    }, 550);

    const subtitleTimer = setTimeout(() => {
      dispatch("subtitleAnimationComplete");
    }, 700);

    window.addEventListener("ziplist-items-landed", handleTranscriptionLanded);

    return () => {
      clearTimeout(titleTimer);
      clearTimeout(subtitleTimer);
      if (celebrateTimer) clearTimeout(celebrateTimer);
      window.removeEventListener(
        "ziplist-items-landed",
        handleTranscriptionLanded,
      );
    };
  });

  function getLetterDelay(index) {
    return `${index * 0.025}s`;
  }
</script>

<!-- Typography with improved kerning and weight using font-variation-settings -->
<div class="title-container relative">
  <!-- The Floating Dude — shared Mascot component (SoftStack standard).
       Named label + live state so screen readers can tell it apart from the
       record button (the old static "Start recording" never flipped). -->
  <Mascot
    ariaLabel={$isTranscribing
      ? "ZipList mascot — working on your list"
      : $isRecording
        ? "ZipList mascot — stop recording"
        : "ZipList mascot — start recording"}
    active={$isRecording}
    thinking={$isTranscribing}
    {celebrating}
    on:click={handleDudeClick}
    on:holdstart={() => dispatch("holdstart")}
    on:holdend={() => dispatch("holdend")}
  />

  <h1
    class="staggered-text mb-1 cursor-default select-none text-center text-[clamp(3rem,9vmin_+_1.1rem,8rem)] font-black tracking-normal"
    style="font-weight: 900; letter-spacing: 0; font-feature-settings: 'kern' 1; font-kerning: normal; font-variation-settings: 'wght' 900, 'opsz' 32;"
    aria-label={title}
  >
    <!-- Use aria-hidden for spans if H1 has aria-label -->
    <span class="ziplist-main-word">
      {#each titleCharacters as character, index}
        <span
          class="stagger-letter"
          style={`--letter-delay:${getLetterDelay(index)}`}
          aria-hidden="true">{character}</span
        >
      {/each}
    </span>

    {#if showAppSuffix}
      <span
        class="app-suffix-container stagger-letter"
        style={`--letter-delay:${getLetterDelay(titleCharacters.length)}; position: relative;`}
      >
        <span class="suffix-wrapper">
          <AppSuffix
            color="#FFB000"
            size="35%"
            offsetX="-0.6em"
            offsetY="0px"
            position="bottom-right"
            customClass="title-suffix"
          />
        </span>
      </span>
    {/if}
  </h1>
</div>

<!-- Subheadline: TalkType canon when empty, tucked when items exist -->
<p
  class="slide-in-subtitle mx-auto mb-6 mt-3 max-w-prose cursor-default select-none text-center text-sm font-medium leading-relaxed tracking-normal text-[#1e1714]/85 sm:mb-7 sm:mt-6 sm:text-lg sm:font-normal sm:text-[#1e1714]/90 md:text-xl lg:text-2xl"
>
  {#each subtitle.split("\n") as line, i}
    {#if i > 0}<br />{/if}{line}
  {/each}
</p>

<style>
  /* Mascot styling lives in the shared Mascot component (ui/Mascot.svelte). */

  /* Staggered text animation for title - TalkType canon (1.1 line-height) */
  .staggered-text {
    line-height: 1.1;
    opacity: 1;
    font-feature-settings: "kern" 1;
    font-kerning: normal;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }

  .stagger-letter {
    display: inline-block;
    opacity: 0;
    transform: translateY(10px) translateZ(0);
    animation: staggerFadeIn 0.38s cubic-bezier(0.19, 1, 0.22, 1) forwards;
    animation-delay: var(--letter-delay, 0s);
    will-change: transform, opacity;
    backface-visibility: hidden;
  }

  @keyframes staggerFadeIn {
    0% {
      opacity: 0;
      transform: translateY(10px);
    }
    100% {
      opacity: 1;
      transform: translateY(0);
    }
  }

  /* Slide-in animation for subtitle - with hardware acceleration for performance */
  .slide-in-subtitle {
    opacity: 0;
    transform: translateY(8px);
    animation: slideIn 0.44s cubic-bezier(0.19, 1, 0.22, 1) forwards;
    animation-delay: 0.14s;
    will-change: transform, opacity;
    backface-visibility: hidden;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    font-feature-settings: "kern" 1;
    font-kerning: normal;
    max-inline-size: 52ch;
    text-wrap: balance;
    white-space: pre-line;
    line-height: 1.4;
  }

  :global(html[data-has-items="true"]) .slide-in-subtitle {
    margin-top: 0.375rem;
    margin-bottom: 0.5rem;
  }

  @media (min-width: 640px) {
    :global(html[data-has-items="true"]) .slide-in-subtitle {
      margin-top: 0.875rem;
      margin-bottom: 1rem;
    }
  }

  @keyframes slideIn {
    0% {
      opacity: 0;
      transform: translateY(10px);
    }
    100% {
      opacity: 1;
      transform: translateY(0);
    }
  }

  /* Main container for title to help with centering */
  .title-container {
    display: flex;
    flex-direction: column;
    align-items: center;
    position: relative;
  }

  /* Container to visually center the main "Ziplist" word */
  .ziplist-main-word {
    display: inline-block;
    position: relative;
  }

  /* App suffix container styling */
  .app-suffix-container {
    display: inline-block;
    width: 0;
    height: 0;
    overflow: visible;
  }

  /* Suffix wrapper for precise positioning */
  .suffix-wrapper {
    position: absolute;
    display: inline-block;
    bottom: 0;
    right: 0.25em; /* Positioned more to the left under the 'pe' */
    z-index: 1;
  }

  /* Simple styles for the suffix in title context */
  :global(.title-suffix) {
    letter-spacing: 0;
    font-variation-settings: inherit;
  }

  /* Short desktop viewports (empty state matches TalkType mascot guards;
     active-list viewports also tuck mascot + wordmark so the card surfaces). */
  @media (min-width: 768px) and (max-height: 820px) {
    .title-container :global(.mascot) {
      --mascot-size-md: 192px;
      --mascot-size-lg: 192px;
    }
  }

  @media (min-width: 768px) and (max-height: 650px) {
    .title-container :global(.mascot) {
      --mascot-size-md: 144px;
      --mascot-size-lg: 144px;
    }
  }

  @media (min-width: 768px) and (max-height: 840px) {
    :global(html[data-has-items="true"]) .title-container :global(.mascot) {
      --mascot-size-md: 164px;
      --mascot-size-lg: 172px;
    }
    :global(html[data-has-items="true"]) h1.staggered-text {
      font-size: 3.85rem;
      line-height: 1.05;
    }
    :global(html[data-has-items="true"]) .slide-in-subtitle {
      margin-top: 0.45rem;
      margin-bottom: 0.35rem;
    }
  }

  /* Squat laptops with active lists: smaller still. */
  @media (min-width: 768px) and (max-height: 740px) {
    :global(html[data-has-items="true"]) .title-container :global(.mascot) {
      --mascot-size-md: 144px;
      --mascot-size-lg: 148px;
    }
    :global(html[data-has-items="true"]) h1.staggered-text {
      font-size: 3.25rem;
    }
    :global(html[data-has-items="true"]) .slide-in-subtitle {
      margin-top: 0.35rem;
      margin-bottom: 0.25rem;
    }
  }

  @media (max-width: 640px) {
    h1.staggered-text {
      font-size: 3rem;
      line-height: 1.1;
    }

    /* Adjust suffix for tablet screens */
    .suffix-wrapper {
      transform: scale(0.98);
    }

    .slide-in-subtitle {
      max-inline-size: 28ch;
      font-size: 1rem;
      line-height: 1.6;
      text-wrap: balance;
    }

    :global(html[data-has-items="true"]) .slide-in-subtitle {
      max-inline-size: 32ch !important;
      font-size: 0.88rem;
      line-height: 1.38;
    }
  }

  /* Small mobile adjustments */
  @media (max-width: 480px) {
    /* Further adjust suffix for small screens */
    .suffix-wrapper {
      transform: scale(0.95);
      right: 0.05em;
    }
  }

  /* Respect reduced motion preferences */
  @media (prefers-reduced-motion: reduce) {
    .stagger-letter,
    .slide-in-subtitle {
      animation: none;
      opacity: 1;
      transform: none;
      will-change: auto;
    }
  }
</style>
