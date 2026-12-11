<script>
  import { tick } from "svelte";
  import { theme } from "$lib";
  import { ModalCloseButton } from "./index.js";
  import ThemeMascot from "../settings/ThemeMascot.svelte";

  export let closeModal = () => {};
  export let listName = "List";
  export let onSmartSplit = null;
  export let onAddLines = null;

  let text = "";
  let isSplitting = false;
  let textareaEl = null;

  export async function focusTextarea() {
    await tick();
    textareaEl?.focus();
  }

  $: trimmed = text.trim();
  $: hasText = trimmed.length > 0;

  async function handleSmartSplit() {
    if (!hasText || isSplitting || !onSmartSplit) return;
    isSplitting = true;
    try {
      const done = await onSmartSplit(text);
      if (done !== false) {
        text = "";
        closeModal();
      }
    } finally {
      isSplitting = false;
    }
  }

  async function handleAddLines() {
    if (!hasText || isSplitting || !onAddLines) return;
    const done = await onAddLines(text);
    if (done !== false) {
      text = "";
      closeModal();
    }
  }

  function handleKeydown(event) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void handleSmartSplit();
    }
  }
</script>

<dialog
  id="paste_list_modal"
  class="modal"
  aria-labelledby="paste_list_modal_title"
  aria-modal="true"
>
  <div class="zl-modal-md zl-modal-contained modal-box relative">
    <form method="dialog">
      <ModalCloseButton
        {closeModal}
        label="Close paste modal"
        modalId="paste_list_modal"
      />
    </form>

    <div
      class="zl-modal-scroll-area min-h-0 space-y-3 overflow-y-auto overflow-x-hidden pb-1 pr-0.5"
    >
      <!-- Header -->
      <div class="flex items-center gap-2 pr-10">
        <div class="paste-mascot-badge shrink-0" aria-hidden="true">
          <ThemeMascot theme={$theme} size="22px" />
        </div>
        <div class="min-w-0">
          <h3
            id="paste_list_modal_title"
            class="truncate text-lg font-black leading-tight tracking-tight text-[#1e1714]"
          >
            Paste list
          </h3>
          <p class="truncate text-[11px] font-bold text-[#5c514a]">
            Drop text into "{listName}"
          </p>
        </div>
      </div>

      <textarea
        bind:this={textareaEl}
        bind:value={text}
        rows="5"
        disabled={isSplitting}
        placeholder="Paste a recipe, message, or list..."
        aria-label="Paste a recipe, message, or list"
        class="paste-textarea"
        on:keydown={handleKeydown}
      ></textarea>

      <div class="paste-actions">
        <button
          type="button"
          class="paste-primary-btn"
          disabled={!hasText || isSplitting}
          aria-busy={isSplitting}
          on:click={handleSmartSplit}
        >
          <span>{isSplitting ? "Splitting..." : "Smart split"}</span>
        </button>

        <button
          type="button"
          class="paste-secondary-btn"
          disabled={!hasText || isSplitting}
          on:click={handleAddLines}
        >
          <span>Add as lines</span>
        </button>
      </div>
    </div>
  </div>

  <button
    type="button"
    class="modal-backdrop"
    on:click={closeModal}
    on:keydown={(e) => e.key === "Enter" && closeModal()}
    aria-label="Close paste modal"
  ></button>
</dialog>

<style>
  .paste-mascot-badge {
    display: flex;
    width: 2.25rem;
    height: 2.25rem;
    align-items: center;
    justify-content: center;
    border-radius: 0.75rem;
    border: 2px solid #1e1714;
    background: linear-gradient(
      145deg,
      #fffef7 0%,
      color-mix(in srgb, var(--zl-vibe-control-bg, #ffb000) 24%, #fbf1e4) 100%
    );
    box-shadow: 1.5px 1.5px 0 #1e1714;
  }

  .paste-textarea {
    width: 100%;
    min-height: 7.5rem;
    padding: 0.75rem 0.9rem;
    border-radius: 1rem;
    border: 2px solid #1e1714 !important;
    background: #fffef7 !important;
    color: #1e1714;
    font-family: "Space Mono", monospace;
    font-size: 0.9rem;
    font-weight: 700;
    line-height: 1.45;
    resize: vertical;
    box-shadow: 2px 2px 0 #1e1714 !important;
    outline: none !important;
    transition: box-shadow 0.15s ease;
  }

  .paste-textarea::placeholder {
    color: #6e635a;
    font-weight: 600;
  }

  .paste-textarea:focus {
    box-shadow: 3px 3px 0 #1e1714 !important;
  }

  .paste-actions {
    display: flex;
    align-items: center;
    gap: 0.55rem;
  }

  .paste-primary-btn,
  .paste-secondary-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 46px;
    padding: 0.55rem 1rem;
    border-radius: 0.875rem;
    border: 2px solid #1e1714;
    color: #1e1714;
    font-size: 0.86rem;
    font-weight: 900;
    white-space: nowrap;
    cursor: pointer;
    box-shadow: 2.5px 2.5px 0 #1e1714;
    transition:
      transform 0.15s cubic-bezier(0.34, 1.56, 0.64, 1),
      box-shadow 0.15s ease,
      background-color 0.15s ease;
  }

  .paste-primary-btn {
    flex: 1 1 auto;
    background: var(--zl-cta-color, #ffb000);
  }

  .paste-secondary-btn {
    flex: 0 0 auto;
    background: #fffef7;
  }

  .paste-primary-btn:hover:not(:disabled),
  .paste-secondary-btn:hover:not(:disabled) {
    transform: translateY(-1px);
    box-shadow: 3.5px 3.5px 0 #1e1714;
  }

  .paste-primary-btn:active:not(:disabled),
  .paste-secondary-btn:active:not(:disabled) {
    transform: translateY(1px);
    box-shadow: 1px 1px 0 #1e1714;
  }

  /* Crisp, accessible disabled styling — never pale tan on yellow */
  .paste-primary-btn:disabled,
  .paste-secondary-btn:disabled {
    background: #fbf1e4;
    border-color: rgba(30, 23, 20, 0.32);
    color: rgba(30, 23, 20, 0.55);
    box-shadow: none;
    cursor: not-allowed;
  }
</style>
