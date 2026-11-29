<!--
  Branded error page — catches 404s and any unhandled route errors so ZipList
  never falls through to SvelteKit's cold framework default. Warm, on-brand,
  and never alarming: a missing page is a gentle nudge home, not a red wall.
-->
<script>
  import { page } from "$app/stores";
  import BrandMark from "$lib/components/ui/BrandMark.svelte";
  import { Mascot } from "$lib/components/ui";
  import { fly } from "svelte/transition";

  $: status = $page.status || 500;
  $: isNotFound = status === 404;

  function reloadPage() {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  }
</script>

<svelte:head>
  <title>{isNotFound ? "404 — ZipList" : `${status} — ZipList`}</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<a class="skip-link" href="#main-content">Skip to main content</a>

<div class="zl-error-shell">
  <header class="zl-error-brand-row">
    <BrandMark />
  </header>

  <main id="main-content" class="zl-error-main" tabindex="-1">
    <section
      class="zl-error-card"
      aria-labelledby="zl-error-heading"
      in:fly={{ y: 16, duration: 220 }}
    >
      <div class="zl-error-mascot" aria-hidden="true">
        <Mascot interactive={false} aura={false} />
      </div>

      <p class="zl-error-pill" class:zl-error-pill--warn={!isNotFound}>
        {isNotFound ? "404 · Off the pad" : `${status} · Snag`}
      </p>

      {#if isNotFound}
        <h1 id="zl-error-heading">Not on the list.</h1>
        <p class="zl-error-copy">
          That path wandered off the page. Saved lists are right back at ZipList.
        </p>
      {:else}
        <h1 id="zl-error-heading">List tangled for a second.</h1>
        <p class="zl-error-copy">
          A brief hitch on this end — lists stay safe on device. Reload or head back home.
        </p>
      {/if}

      <div class="zl-error-actions">
        {#if isNotFound}
          <a href="/" class="zl-error-btn">Back to ZipList</a>
        {:else}
          <button type="button" class="zl-error-btn" on:click={reloadPage}>
            Try again
          </button>
          <a href="/" class="zl-error-btn zl-error-btn--secondary">
            Back to ZipList
          </a>
        {/if}
      </div>
    </section>
  </main>
</div>

<style>
  .skip-link {
    position: fixed;
    top: 0.75rem;
    left: 0.75rem;
    z-index: 1000;
    transform: translateY(-160%);
    border: 3px solid #1e1714;
    border-radius: 12px;
    background: #ffb000;
    color: #1e1714;
    font-family: "Space Mono", monospace;
    font-weight: 800;
    font-size: 0.88rem;
    padding: 0.65rem 0.9rem;
    text-decoration: none;
    box-shadow: 4px 4px 0 #1e1714;
    transition: transform 0.15s ease;
  }

  .skip-link:focus,
  .skip-link:focus-visible {
    transform: translateY(0);
    outline: 3px solid #1e1714;
    outline-offset: 3px;
  }

  .zl-error-shell {
    width: 100%;
    max-width: 600px;
    margin: 0 auto;
    padding: 1rem;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
  }

  /* Keep the brand's cream ground even on the error route (otherwise the page
     falls through to the dark html background). */
  :global(body:has(.zl-error-shell)) {
    background-color: #fff6e6;
    background-image: radial-gradient(
      circle at 50% 35%,
      #fff8ed 0%,
      #fff6e6 52%,
      #fff3df 82%,
      #ffefda 100%
    );
  }

  .zl-error-brand-row {
    width: 100%;
    max-width: min(540px, calc(100vw - 2rem));
    margin: 0.5rem auto 0.35rem;
    padding-inline: 0.35rem;
  }

  .zl-error-main {
    flex: 1;
    display: grid;
    place-items: center;
    padding-block: 1rem;
  }

  .zl-error-main:focus {
    outline: none;
  }

  .zl-error-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    width: min(100%, 460px);
    padding: 2.25rem 1.75rem;
    background: #fbf1e4;
    border: 2.5px solid #1e1714;
    border-radius: 28px;
    box-shadow: 5px 5px 0 #1e1714;
    box-sizing: border-box;
  }

  .zl-error-mascot {
    width: 112px;
    height: 112px;
    margin: 0 auto 0.75rem;
  }

  .zl-error-pill {
    margin: 0 0 0.65rem;
    padding: 0.28rem 0.75rem;
    border-radius: 999px;
    border: 1.5px solid #1e1714;
    background: #fffef7;
    color: #1e1714;
    font-family: "Space Mono", monospace;
    font-size: 0.74rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .zl-error-pill--warn {
    border-color: var(--zl-caution-ink, #8f3a28);
    background: #fff0eb;
    color: var(--zl-caution-ink, #8f3a28);
  }

  .zl-error-card h1 {
    font-family: "Space Mono", monospace;
    font-size: clamp(1.4rem, 5vw, 1.85rem);
    font-weight: 800;
    line-height: 1.2;
    margin: 0 0 0.6rem;
    color: #1e1714;
    text-wrap: balance;
  }

  .zl-error-copy {
    font-family: "Space Mono", monospace;
    font-size: 0.92rem;
    color: #4a3f3a;
    margin: 0 0 1.65rem;
    max-width: 34ch;
    line-height: 1.55;
  }

  .zl-error-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.75rem;
    width: 100%;
  }

  .zl-error-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    background: var(--zl-cta-color, #ffb000);
    color: #1e1714;
    border: 2px solid #1e1714;
    border-radius: 999px;
    padding: 0.65rem 1.55rem;
    font-family: "Space Mono", monospace;
    font-size: 0.92rem;
    font-weight: 700;
    text-decoration: none;
    cursor: pointer;
    transition:
      transform 0.16s ease,
      box-shadow 0.16s ease;
    box-shadow: 3px 3px 0 #1e1714;
  }

  .zl-error-btn--secondary {
    background: #fffef7;
  }

  .zl-error-btn:hover {
    transform: translate(-1px, -1px);
    box-shadow: 4px 4px 0 #1e1714;
  }

  .zl-error-btn:active {
    transform: translate(1px, 1px);
    box-shadow: 1px 1px 0 #1e1714;
  }

  .zl-error-btn:focus-visible {
    outline: 3px solid #1e1714;
    outline-offset: 3px;
  }

  @media (max-width: 480px) {
    .zl-error-shell {
      padding: 0.75rem;
    }
    .zl-error-card {
      padding: 1.85rem 1.25rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .skip-link,
    .zl-error-btn {
      transition: none;
    }
    .zl-error-btn:hover,
    .zl-error-btn:active {
      transform: none;
    }
  }
</style>
