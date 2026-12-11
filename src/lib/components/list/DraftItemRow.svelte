<script>
  import { fade, fly } from "svelte/transition";
  import { autoFocus } from "./autoFocus.js";
  import { extractTags, tagColour } from "$lib/services/lists/itemTags";

  export let listId;
  export let draftItemText = "";
  export let inputNode = null;
  export let staggerDelay = 0;
  export let onSaveDraft = () => {};
  export let onDraftKeyDown = () => {};
  export let onTyping = () => {};
  export let onCancelDraft = () => {};
  export let onDraftPaste = () => {};
  /** Tags this list already uses — offered only when actively typing a #tag. */
  export let suggestedTags = [];
  /** Other lists in the deck — offered only when actively typing a → portal. */
  export let moveTargets = [];
  /** When true, omits the outer <li> wrapper so a parent keyed {#each} owns the animated <li>. */
  export let bare = false;

  $: isDraftPortal = /^(\u2192|->)\s*/.test(draftItemText);

  // Silent inline syntax: reveal minimal suggestion chips ONLY when the user
  // explicitly types `#` or `→`. Zero permanent pill chrome below the input.
  $: typedTags = extractTags(draftItemText).tags;
  $: hashMatch = draftItemText.match(/(?:^|\s)#([\p{L}\p{N}_-]*)$/u);
  $: partialQuery = hashMatch ? hashMatch[1].toLowerCase() : null;

  $: tagOffers = (() => {
    if (partialQuery === null) return [];
    const unselected = suggestedTags.filter((tag) => !typedTags.includes(tag));
    if (partialQuery.length > 0) {
      return unselected
        .filter((tag) => tag.toLowerCase().startsWith(partialQuery))
        .slice(0, 5);
    }
    return unselected.slice(0, 5);
  })();

  $: showInlineSuggestions =
    (isDraftPortal && moveTargets.length > 0) || tagOffers.length > 0;

  function selectPortalTarget(targetName) {
    draftItemText = `→ ${targetName}`;
    inputNode?.focus();
  }

  function appendTag(tag) {
    if (partialQuery !== null) {
      draftItemText = draftItemText.replace(
        /(?:^|\s)#([\p{L}\p{N}_-]*)$/u,
        (match) => {
          const lead = match.startsWith(" ") ? " " : "";
          return `${lead}#${tag} `;
        },
      );
    }
    inputNode?.focus();
  }
  function handleDraftBlur(event) {
    const next = event?.relatedTarget;
    const row = event?.currentTarget?.closest?.(".zl-draft-item");
    if (next && row && row.contains(next)) {
      return;
    }
    onSaveDraft({ fromBlur: true });
  }

  function handleDraftRowFocusOut(event) {
    const next = event?.relatedTarget;
    const row = event?.currentTarget;
    if (next && row && row.contains(next)) {
      return;
    }
    // If focus moved out from a non-input control inside the row (like cancel
    // or a tag chip), commit any remaining draft text cleanly.
    if (event.target !== inputNode && draftItemText.trim()) {
      onSaveDraft({ fromBlur: true });
    }
  }
</script>

{#snippet draftBody()}
  <div class="zl-checkbox-wrapper zl-draft-checkbox" aria-hidden="true">
    <span class="zl-checkbox-custom"></span>
  </div>

  <div class="edit-wrapper">
    <input
      id="draft-item-{listId}"
      class="zl-edit-input zl-draft-input"
      type="text"
      autocomplete="off"
      autocorrect="on"
      autocapitalize="sentences"
      spellcheck="false"
      name="zl-entry-item"
      inputmode="text"
      enterkeyhint="next"
      data-1p-ignore
      data-lpignore="true"
      data-form-type="other"
      maxlength="240"
      placeholder="New item..."
      aria-label="New item text"
      bind:value={draftItemText}
      bind:this={inputNode}
      on:blur={handleDraftBlur}
      on:keydown={onDraftKeyDown}
      on:paste={onDraftPaste}
      on:input={(event) => onTyping(event.currentTarget.value)}
      transition:fade={{ duration: 120 }}
      use:autoFocus
    />
  </div>

  <button
    type="button"
    class="zl-item-delete-button zl-draft-cancel"
    data-swipe-ignore="true"
    on:pointerdown|preventDefault
    on:click|stopPropagation={onCancelDraft}
    aria-label="Cancel new item"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <line x1="18" y1="6" x2="6" y2="18"></line>
      <line x1="6" y1="6" x2="18" y2="18"></line>
    </svg>
  </button>

  {#if showInlineSuggestions}
    <div
      class="zl-draft-tags"
      role="toolbar"
      aria-label="Suggestions"
      tabindex="-1"
      on:pointerdown|preventDefault
    >
      {#if isDraftPortal && moveTargets.length > 0}
        {#each moveTargets.slice(0, 5) as target (target.id)}
          <button
            type="button"
            class="zl-draft-tag zl-draft-portal-offer"
            style={target.primary ? `--tag-colour: ${target.primary}` : ""}
            data-swipe-ignore="true"
            on:pointerdown|preventDefault
            on:click|stopPropagation={() => selectPortalTarget(target.name)}
          >
            → {target.name}
          </button>
        {/each}
      {:else}
        {#each tagOffers as tag (tag)}
          <button
            type="button"
            class="zl-draft-tag"
            style={`--tag-colour: ${tagColour(tag)}`}
            data-swipe-ignore="true"
            on:pointerdown|preventDefault
            on:click|stopPropagation={() => appendTag(tag)}
          >
            #{tag}
          </button>
        {/each}
      {/if}
    </div>
  {/if}
{/snippet}

{#if bare}
  {@render draftBody()}
{:else}
  <li
    class="zl-item editing zl-draft-item"
    in:fly={{ y: 12, duration: 180, delay: staggerDelay }}
    out:fly={{ y: -8, duration: 150 }}
    role="listitem"
    on:focusout={handleDraftRowFocusOut}
  >
    {@render draftBody()}
  </li>
{/if}
