<script>
  import { createEventDispatcher } from "svelte";
  import { fade } from "svelte/transition";

  export let message = "Nothing came out of that one. Another listen?";
  export let canRetry = false;
  export let isRetrying = false;
  export let isError = false;

  const dispatch = createEventDispatcher();
</script>

<div
  class="zl-voice-status mx-auto mb-3 flex w-[min(100%,30rem)] items-center justify-between gap-3"
  class:is-error={isError}
  role={isError ? "alert" : "status"}
  transition:fade={{ duration: 180 }}
>
  <span class="zl-voice-status-text">
    {message}
  </span>
  <span class="flex shrink-0 items-center gap-1.5">
    {#if canRetry}
      <button
        type="button"
        class="zl-voice-retry-button"
        disabled={isRetrying}
        on:click={() => dispatch("retry")}
      >
        {isRetrying ? "Listening..." : "Try again"}
      </button>
    {/if}
    <button
      type="button"
      class="zl-voice-dismiss"
      on:click={() => dispatch("dismiss")}
      aria-label="Dismiss"
    >
      ✕
    </button>
  </span>
</div>

<style>
  /* Wears the list-row anatomy (warm cream surface, quiet sepia border,
     16px corners) so voice recovery belongs to the list column rather than
     shouting with a harsh alert box. */
  .zl-voice-status {
    background: var(--zl-item-bg, #fbf1e4);
    border: var(--zl-item-border-width, 2px) solid
      var(--zl-item-border-color, rgba(30, 23, 20, 0.14));
    border-radius: 16px;
    padding: 0.7rem 0.85rem;
  }

  .zl-voice-status.is-error {
    border-color: color-mix(in srgb, #e07a5f 45%, rgba(30, 23, 20, 0.18));
  }

  .zl-voice-status-text {
    color: var(--zl-text-color-primary, #1e1714);
    font-size: 0.86rem;
    font-weight: 700;
    line-height: 1.35;
  }

  .zl-voice-retry-button {
    background: var(--zl-cta-color, #ffb000);
    border: 0;
    border-radius: 999px;
    color: #1e1714;
    cursor: pointer;
    font-size: 0.78rem;
    font-weight: 900;
    min-height: 44px;
    padding: 0 0.95rem;
    transition: transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .zl-voice-retry-button:active:not(:disabled) {
    transform: scale(0.94);
  }

  .zl-voice-retry-button:disabled {
    cursor: default;
    opacity: 0.6;
  }

  .zl-voice-dismiss {
    background: transparent;
    border: 0;
    border-radius: 50%;
    color: var(--zl-text-color-secondary, #3a2f2a);
    cursor: pointer;
    font-size: 0.8rem;
    min-height: 44px;
    min-width: 34px;
    opacity: 0.65;
  }

  .zl-voice-dismiss:hover {
    opacity: 1;
  }

  @media (prefers-reduced-motion: reduce) {
    .zl-voice-retry-button {
      transition: none;
    }
  }
</style>
