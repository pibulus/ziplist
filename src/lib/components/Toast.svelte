<script>
  import { onMount } from "svelte";
  import { fly } from "svelte/transition";
  import { backOut, cubicOut } from "svelte/easing";
  import { activeList } from "$lib/services/lists/listsStore";
  import {
    activeToast,
    ctaToastHosts,
    dialogOpen,
    dismissToast,
    ensureToastListener,
  } from "$lib/services/infrastructure/toastStore";

  const ICONS = {
    info: "M13 16h-1v-4h-1m1-4h.01M12 2a10 10 0 100 20 10 10 0 000-20z",
    success: "M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z",
    warning:
      "M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z",
    error:
      "M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z",
  };

  let toastContainer = null;

  // Fallback pill renders ONLY when no full-size morphing CTA pill is on screen
  // (e.g. list-first compact corner mic, /about, or while a <dialog> covers the CTA).
  // Strictly single-slot and anchored cleanly at bottom-center — never over the mascot.
  $: shouldRenderFallback =
    Boolean($activeToast) && ($ctaToastHosts === 0 || $dialogOpen);

  $: accentColor = $activeList?.primaryColor || "";

  // Re-top the manual popover whenever fallback visibility or active toast/dialog
  // changes so it ALWAYS paints above any freshly opened native <dialog>, and
  // hide it cleanly when not needed.
  $: if (toastContainer) {
    if (shouldRenderFallback && $activeToast) {
      if (typeof toastContainer.showPopover === "function") {
        try {
          if (toastContainer.matches?.(":popover-open")) {
            toastContainer.hidePopover();
          }
          toastContainer.showPopover();
        } catch {
          // Popover unsupported or disconnected
        }
      }
    } else if (typeof toastContainer.hidePopover === "function") {
      try {
        if (toastContainer.matches?.(":popover-open")) {
          toastContainer.hidePopover();
        }
      } catch {
        // Already hidden
      }
    }
  }

  function handleActionClick(event) {
    event.stopPropagation();
    const action = $activeToast?.action;
    if (action?.onClick) {
      action.onClick();
    }
    dismissToast();
  }

  onMount(() => {
    ensureToastListener();
  });
</script>

<!-- Single-slot screen-reader live region + fallback pill when the main morphing CTA
     is hidden behind a modal or collapsed into compact corner mode. -->
<div
  bind:this={toastContainer}
  popover="manual"
  class="toast-container"
  style={accentColor ? `--toast-list-accent: ${accentColor}` : ""}
  role="status"
  aria-live="polite"
  aria-atomic="true"
>
  {#if $activeToast && !shouldRenderFallback}
    <span class="sr-only">{$activeToast.message}</span>
  {/if}

  {#if shouldRenderFallback && $activeToast}
    {#key $activeToast.id}
      <div
        class="toast-item toast-{$activeToast.type}"
        in:fly={{ y: 14, duration: 220, easing: backOut }}
        out:fly={{ y: 10, duration: 150, easing: cubicOut }}
      >
        <button
          type="button"
          class="toast-dismiss-trigger"
          on:click={dismissToast}
          aria-label="{$activeToast.message}. Dismiss notification."
        >
          <svg
            class="toast-icon"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d={ICONS[$activeToast.type] || ICONS.info} />
          </svg>
          <span class="toast-message">{$activeToast.message}</span>
        </button>

        {#if $activeToast.action}
          <button
            type="button"
            class="toast-action-btn"
            on:click={handleActionClick}
          >
            {$activeToast.action.label}
          </button>
        {/if}
      </div>
    {/key}
  {/if}
</div>

<style>
  .toast-container {
    border: none;
    background: transparent;
    padding: 0 1rem;
    margin: 0;
    inset: auto;
    position: fixed;
    bottom: calc(
      var(--zl-footer-height, 4.75rem) + env(safe-area-inset-bottom, 0px) +
        0.75rem
    );
    left: 50%;
    transform: translateX(-50%);
    z-index: 99999;
    display: flex;
    flex-direction: column;
    align-items: center;
    pointer-events: none;
    width: 100%;
    max-width: 26rem;
  }

  .toast-item {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 0.55rem 0.35rem 0.85rem;
    border-radius: 9999px;
    border: 2px solid #1e1714;
    background: color-mix(
      in srgb,
      var(--toast-list-accent, var(--zl-vibe-control-bg, #ffb000)) 34%,
      #fffef7
    );
    color: #1e1714;
    font-size: 0.875rem;
    font-weight: 800;
    letter-spacing: 0;
    box-shadow: 3px 3px 0 #1e1714;
    max-width: 100%;
    min-height: 44px;
    transition:
      transform 0.16s cubic-bezier(0.34, 1.56, 0.64, 1),
      box-shadow 0.16s ease;
  }

  .toast-dismiss-trigger {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
    min-height: 36px;
    padding: 0.2rem 0.35rem 0.2rem 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
    text-align: left;
  }

  .toast-item:hover {
    transform: translateY(-1px);
    box-shadow: 4px 4px 0 #1e1714;
  }

  .toast-icon {
    width: 1.05rem;
    height: 1.05rem;
    flex-shrink: 0;
  }

  .toast-warning {
    background: color-mix(in srgb, #ffb000 32%, #fffef7);
  }

  .toast-error {
    background: color-mix(in srgb, #ff8a7a 34%, #fffef7);
  }

  .toast-message {
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .toast-action-btn {
    flex-shrink: 0;
    min-height: 44px;
    padding: 0.35rem 0.85rem;
    border-radius: 9999px;
    border: 1.5px solid #1e1714;
    background: #fffef7;
    color: #1e1714;
    font-size: 0.75rem;
    font-weight: 900;
    cursor: pointer;
    box-shadow: 1.5px 1.5px 0 #1e1714;
    transition:
      transform 0.14s cubic-bezier(0.34, 1.56, 0.64, 1),
      box-shadow 0.14s ease;
  }

  .toast-action-btn:hover {
    transform: translateY(-1px);
    box-shadow: 2px 2px 0 #1e1714;
  }

  .toast-action-btn:active {
    transform: translateY(1px);
    box-shadow: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .toast-item,
    .toast-action-btn {
      transition: none !important;
    }
  }
</style>
