<script>
  import { onMount } from "svelte";
  import BrandMark from "$lib/components/ui/BrandMark.svelte";
  import FooterCharm from "$lib/components/FooterCharm.svelte";

  /* The footer is fixed, so anything docked above it has to know how tall it
     is — and three separate places were GUESSING. The list-first record button
     guessed 4.25rem (68px) against a footer that is 85px on desktop, so it sat
     17px inside the footer. Publish the measured height once instead; a guess
     cannot drift out of date if there is no guess. */
  let footerEl;
  onMount(() => {
    if (!footerEl || typeof ResizeObserver === "undefined") return;
    const publish = () => {
      document.documentElement.style.setProperty(
        "--zl-footer-height",
        `${Math.round(footerEl.getBoundingClientRect().height)}px`,
      );
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(footerEl);
    return () => observer.disconnect();
  });

  export let title = "ZipList | Talk a List. Tick It Off.";
  export let description =
    "Make a checklist by talking. ZipList is a warm little web app for groceries, errands, packing, gear, chores, and quick shared lists.";
  export let keywords =
    "voice checklist app, talk to list, voice to list, grocery checklist, shared checklist, packing checklist, web checklist app";
  export let canonical = "https://ziplist.app/";
  export let robots = "index, follow, max-image-preview:large";
  export let ogTitle = "";
  export let ogDescription = "";
  export let ogUrl = "";
  export let ogImage = "https://ziplist.app/og-card.png";
  // Describes og-card.png as it actually is — TalkType-formula card since 2026-08-07.
  export let ogImageAlt =
    "ZipList's speech-bubble mascot above the ZipList.app wordmark and a yellow strip reading: the talkable shareable list thing — with a pink no-signup badge.";
  export let ogType = "website";
  /* Locale and the hreflang pair are per-ROUTE, not per-site: /for/groceries
     pairs with /es/mandado, not with the Spanish homepage. Defaults keep the
     old behaviour for any page that does not care. */
  export let ogLocale = "en_US";
  export let hreflangEn = null;
  export let hreflangEs = null;
  export let footerYear = new Date().getFullYear();
  export let appName = "ZipList";
  export let listFirst = false;

  $: resolvedOgTitle = ogTitle || title;
  $: resolvedOgDescription = ogDescription || description;
  $: resolvedOgUrl = ogUrl || canonical;
</script>

<svelte:head>
  <title>{title}</title>
  <meta name="description" content={description} />
  <meta name="keywords" content={keywords} />
  <meta name="robots" content={robots} />
  {#if canonical}
    <link rel="canonical" href={canonical} />
    {#if hreflangEn || hreflangEs}
      <!-- Only claim the languages that exist. An English-only page emits en
           and x-default; pointing it at /es tells Google the wrong thing. -->
      {#if hreflangEn}
        <link rel="alternate" hreflang="en" href={hreflangEn} />
      {/if}
      {#if hreflangEs}
        <link rel="alternate" hreflang="es" href={hreflangEs} />
      {/if}
      <link
        rel="alternate"
        hreflang="x-default"
        href={hreflangEn || hreflangEs}
      />
    {/if}
  {/if}

  <meta property="og:type" content={ogType} />
  <meta property="og:site_name" content="ZipList" />
  <meta property="og:locale" content={ogLocale} />
  {#if resolvedOgUrl}
    <meta property="og:url" content={resolvedOgUrl} />
  {/if}
  <meta property="og:title" content={resolvedOgTitle} />
  <meta property="og:description" content={resolvedOgDescription} />
  <meta property="og:image" content={ogImage} />
  <meta property="og:image:secure_url" content={ogImage} />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:image:alt" content={ogImageAlt} />

  <meta name="twitter:card" content="summary_large_image" />
  {#if resolvedOgUrl}
    <meta name="twitter:url" content={resolvedOgUrl} />
  {/if}
  <meta name="twitter:title" content={resolvedOgTitle} />
  <meta name="twitter:description" content={resolvedOgDescription} />
  <meta name="twitter:image" content={ogImage} />
  <meta name="twitter:image:alt" content={ogImageAlt} />
</svelte:head>

<a class="skip-link" href="#main-content">Skip to lists</a>

<div
  class="bg-gradient-mesh main center page-shell hero grid min-h-[100dvh] gap-8 px-4 py-6 pb-16 pt-[clamp(4rem,12vh,8rem)] font-sans text-[#1e1714] antialiased sm:px-6 md:px-10 md:pt-[clamp(3rem,10vh,9rem)] lg:pb-16"
  class:list-first-shell={listFirst}
>
  {#if listFirst}
    <!-- The hero is hidden in list-first mode; the letterhead keeps the
         page named without bringing the whole title back -->
    <div class="listfirst-brand">
      <BrandMark href={ogLocale === "es_LA" ? "/es" : "/"} />
    </div>
  {/if}

  <main
    id="main-content"
    tabindex="-1"
    class="mx-auto flex w-full max-w-md flex-col items-center sm:max-w-lg md:max-w-2xl"
  >
    <slot />
  </main>

  <!-- Footer section with attribution and Chrome extension info -->
  <footer
    bind:this={footerEl}
    class="footer-component zl-app-footer fixed bottom-0 left-0 right-0 z-10 box-border border-t px-4 py-3 text-center text-xs sm:px-6 sm:py-4 md:px-8"
  >
    <div
      class="footer-row mx-auto flex w-full flex-row items-center justify-between gap-2 sm:gap-3"
    >
      <div
        class="copyright flex min-w-0 shrink items-center justify-center whitespace-nowrap"
      >
        <span class="footer-copy mr-1 text-sm font-medium tracking-normal">
          © {footerYear}
          {appName}
        </span>
        <span class="footer-dot mx-2" aria-hidden="true">•</span>
        <!-- Mobile steps words aside cleanly via clip-path so screen readers
             keep the attribution and only the charm remains visible. -->
        <span class="footer-meta flex min-w-0 items-center text-sm font-light">
          <span class="footer-lead"
            ><a
              class="footer-name shrink-0 font-bold lowercase tracking-tight text-[#1e1714] no-underline transition-colors hover:text-[#ff5ca8]"
              href="https://madebypablo.app"
              target="_blank"
              rel="noopener noreferrer"
              >made by pablo<span class="font-black text-[#ff5ca8]">.</span></a
            ></span
          >
          <FooterCharm charms={["❤️"]} rare={["🍒", "⚡"]} />
          <span class="footer-place"
            ><span class="footer-in">&nbsp;in</span>&nbsp;Melbourne</span
          >
        </span>
      </div>
      <div class="flex shrink-0 items-center">
        <slot name="footer-buttons" />
      </div>
    </div>
  </footer>
</div>

<style>
  @media (max-width: 639px) {
    /* Keep the swipe canvas and its shadow inside a slim native gutter. */
    .page-shell {
      padding-left: 0.45rem;
      padding-right: 0.45rem;
    }
  }

  .skip-link {
    position: fixed;
    top: 0.75rem;
    left: 0.75rem;
    z-index: 1000;
    transform: translateY(-150%);
    border: 3px solid #1e1714;
    border-radius: 12px;
    background: #ffb000;
    color: #1e1714;
    font-family: "Space Mono", monospace;
    font-weight: 800;
    padding: 0.65rem 0.9rem;
    box-shadow: 4px 4px 0 #1e1714;
    transition: transform 0.15s ease;
  }

  .skip-link:focus,
  .skip-link:focus-visible {
    transform: translateY(0);
    outline: 3px solid #1e1714;
    outline-offset: 3px;
  }

  /* The cream ground is the brand's constant — themes express through the
     card, mascot, and accents, never by repainting the page. One stable
     ground keeps theme-switching calm instead of a full costume change. */
  :global(.bg-gradient-mesh) {
    background-color: #fff6e6;
    background-image: radial-gradient(
      circle at 50% 35%,
      #fff8ed 0%,
      #fff6e6 52%,
      #fff3df 82%,
      #ffefda 100%
    );
    /* background-attachment: fixed is intentionally omitted —
       iOS Safari renders it as a flat color on non-viewport elements. */
  }

  .page-shell {
    padding-bottom: calc(5.75rem + env(safe-area-inset-bottom));
  }

  .page-shell.list-first-shell {
    gap: 1.25rem;
    padding-top: max(env(safe-area-inset-top), clamp(2rem, 6svh, 4rem));
  }

  /* Letterhead as page chrome — fixed top-left, above the grid flow */
  .listfirst-brand {
    position: fixed;
    top: max(env(safe-area-inset-top), 0.6rem);
    left: max(env(safe-area-inset-left), 0.9rem);
    z-index: 30;
  }

  footer {
    /* FROZEN ACROSS VIBES (Pablo's call, 2026-08-12), and deliberately the same
       values TalkType uses — four sibling apps wear this bar, so it holding
       still IS the family resemblance. Border and dot used to ride
       --zl-primary/accent-color-rgb, which made the whole shelf change colour
       with the theme. A shade deeper than the page so it reads as its own
       surface rather than a seam. */
    --footer-surface-rgb: 252, 243, 228;
    --zl-footer-border-color: rgba(30, 23, 20, 0.1);
    --zl-footer-shadow: 0 -4px 16px rgba(30, 23, 20, 0.06);
    /* Frosted glass. The Tailwind backdrop-blur-[3px] on the element was
       computing to `none` (never actually applied), so the footer was a
       flat 0.9-alpha panel with list text reading straight through it —
       it looked accidentally transparent rather than deliberately glass.
       Declared here so it can't be dropped, and 3px was too weak to hide
       anything regardless: 14px + saturation is what makes it read as a
       frosted surface instead of a weak veil. */
    --zl-footer-bg-image: linear-gradient(
      90deg,
      rgba(var(--footer-surface-rgb), 0.86),
      rgba(var(--footer-surface-rgb), 0.86)
    );
    --zl-footer-dot-color: rgba(30, 23, 20, 0.3);
    background: var(--zl-footer-bg-image);
    -webkit-backdrop-filter: blur(14px) saturate(1.5);
    backdrop-filter: blur(14px) saturate(1.5);
    /* THE BUG FIX: resting text color is a TOKEN (defined per-theme in
       theme-variables.css), not the hardcoded text-gray-600 Tailwind literal —
       so it stays readable on every theme. */
    color: var(--footer-text-color, #463f3a);
    padding-bottom: max(1rem, env(safe-area-inset-bottom));
  }

  .zl-app-footer {
    color: var(--footer-text-color, #463f3a);
    border-color: var(--footer-border-color, #1e1714);
    border-top: 2px solid var(--footer-border-color, #1e1714);
    background: var(--zl-footer-bg-image);
    box-shadow: var(--zl-footer-shadow);
    -webkit-backdrop-filter: blur(12px) saturate(1.4);
    backdrop-filter: blur(12px) saturate(1.4);
    transition:
      background 0.3s ease,
      box-shadow 0.3s ease;
  }

  @media (min-width: 640px) and (max-width: 899px) {
    .copyright .footer-copy {
      display: none;
    }
  }

  @media (min-width: 640px) and (max-width: 767px) {
    .copyright .footer-dot {
      margin-left: 0.375rem;
      margin-right: 0.375rem;
    }
  }

  @media (max-width: 639px) {
    /* Mobile footer parity with TalkType: the words step aside cleanly
       via clip-path so screen readers keep the attribution, while the
       living charm creature stays visible and interactive! */
    .copyright .footer-copy,
    .copyright .footer-dot {
      display: none;
    }

    .copyright .footer-lead,
    .copyright .footer-place {
      position: absolute;
      width: 1px;
      height: 1px;
      margin: 0;
      padding: 0;
      overflow: hidden;
      white-space: nowrap;
      clip-path: inset(50%);
    }

    .copyright {
      font-size: 0.78rem;
    }

    .copyright .footer-meta {
      font-size: 1.35rem;
    }

    .copyright :global(.footer-charm) {
      padding: 0.3rem 0.45rem;
    }
  }

  /* No backdrop-filter support (or it's disabled): go nearly opaque
     instead. The translucency only earns its keep when the blur is
     actually frosting what's behind it — without it, see-through is
     exactly the bug we're fixing. */
  @supports not (backdrop-filter: blur(1px)) {
    footer {
      --zl-footer-bg-image: linear-gradient(
        90deg,
        rgba(var(--footer-surface-rgb), 0.97),
        rgba(var(--footer-surface-rgb), 0.95),
        rgba(var(--footer-surface-rgb), 0.97)
      );
    }
  }

  .footer-dot {
    color: var(--zl-footer-dot-color);
  }

  /* "Made with [charm] in Melbourne" was reading as a near-invisible whisper
     at font-light + text-sm on the blurred footer. Same warm token as the
     rest of the footer (never black), just weighted so it's genuinely
     legible instead of merely present. */
  .footer-meta {
    color: var(--footer-text-color, #463f3a);
    opacity: 0.92;
  }

  /* List-first tucks the round voice button into the bottom-right corner.
     Reserve just enough that the list's last row still clears it — the old
     11rem was sized for a full-width pill plus a docked dot row, both of
     which are gone. 4.25rem offset + 4rem button = 8.25rem, rounded up. */
  .page-shell.list-first-shell {
    padding-bottom: calc(8.5rem + env(safe-area-inset-bottom)) !important;
  }

  /* Media queries for mobile optimization — TalkType canon when empty,
     progressive tuck once user items exist or list-first mode is active. */
  @media (max-width: 640px) {
    .page-shell {
      padding-top: max(
        env(safe-area-inset-top),
        clamp(4rem, 10svh, 5.5rem)
      ) !important;
      padding-bottom: max(
        6rem,
        calc(env(safe-area-inset-bottom) + 5.5rem)
      ) !important;
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
    }

    :global(html[data-has-items="true"]) .page-shell {
      gap: 0.75rem;
      padding-top: max(
        env(safe-area-inset-top),
        clamp(1.5rem, 4.5svh, 2.75rem)
      ) !important;
    }

    .page-shell.list-first-shell {
      padding-top: max(
        env(safe-area-inset-top),
        clamp(1.25rem, 4svh, 2.25rem)
      ) !important;
      gap: 0.75rem;
    }

    footer {
      padding-top: 0.5rem;
      padding-bottom: max(0.5rem, env(safe-area-inset-bottom));
    }

    footer .footer-row {
      gap: 0.75rem;
    }
  }

  /* Short viewports (SE-class phones, landscape) with active items: compress
     the hero stack so list content + record button stay reachable. */
  @media (max-height: 700px) {
    :global(html[data-has-items="true"]) .page-shell,
    .page-shell.list-first-shell {
      gap: 0.75rem;
      padding-top: max(env(safe-area-inset-top), 1.25rem) !important;
    }
  }

  /* Desktop layout — TalkType canon when empty; tucked when active items exist */
  @media (min-width: 1024px) {
    .page-shell {
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
      padding-top: clamp(3rem, 10vh, 9rem) !important;
      padding-bottom: 10vh !important;
    }

    :global(html[data-has-items="true"]) .page-shell:not(.list-first-shell) {
      gap: 0.9rem;
      padding-top: clamp(1.25rem, 3.5vh, 3.25rem) !important;
    }

    .page-shell.list-first-shell {
      gap: 0.9rem;
      padding-top: clamp(1.5rem, 4vh, 3rem) !important;
    }
  }
</style>
