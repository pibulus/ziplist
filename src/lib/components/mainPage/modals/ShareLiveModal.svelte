<script>
  import { onMount, onDestroy, tick } from "svelte";
  import QRCode from "qrcode";
  import { theme, isContributor } from "$lib";
  import { listsStore } from "$lib/services/lists/listsStore.js";
  import { getPresenceStore } from "$lib/services/realtime/presenceStore.js";
  import { ModalCloseButton } from "./index.js";
  import ThemeMascot from "../settings/ThemeMascot.svelte";
  import {
    avatarLibraryVersion,
    getAvatarColor,
    getAvatarImage,
    getOrCreateAvatar,
    setAvatarName,
  } from "$lib/services/realtime/avatarService.js";
  import {
    soundService,
    hapticService,
    copyTextToClipboard,
  } from "$lib/services/infrastructure";

  export let closeModal = () => {};
  export let listId = "";
  export let listName = "List";
  export let isLive = false;
  export let liveFeatureAvailable = true;
  export let canEndLive = true;
  export let shareUrl = "";
  export let syncPhrase = "";
  export let livePasscode = "";
  export let participantCount = 1;
  export let passportFace = "";
  export let onStartLive = null;
  export let onEndLive = null;
  export let onCopyText = null;
  export let onSendHeart = null;

  let localAvatar = "";
  let editingName = false;
  let nameDraft = "";
  let nameInputEl = null;

  // Pre-live options
  let accessMode = "open"; // "open" | "passcode"
  let passcodeInput = "";
  let lifespan = "7d"; // "24h" | "7d" | "year"
  let isStarting = false;
  let startError = "";

  // Live room state
  let qrDataUrl = "";
  let copiedLink = false;
  let copiedPhrase = false;
  let copiedPasscode = false;
  let copiedText = false;
  let heartSent = false;
  let timers = [];
  let liveUsersCount = null;
  let unsubPresence = null;

  $: reactiveList = listId
    ? $listsStore.lists.find((l) => l.id === listId)
    : null;
  $: if (reactiveList && isLive && reactiveList.isLive === false) {
    isLive = false;
  }
  $: effectiveParticipantCount = Math.max(
    1,
    liveUsersCount ?? participantCount ?? 1,
  );

  $: {
    if (unsubPresence) {
      unsubPresence();
      unsubPresence = null;
    }
    if (isLive && listId) {
      const store = getPresenceStore(listId);
      unsubPresence = store.subscribe((users) => {
        liveUsersCount = Array.isArray(users) && users.length > 0 ? users.length : null;
      });
    } else {
      liveUsersCount = null;
    }
  }

  $: canNativeShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";

  $: if (isLive && shareUrl) {
    void generateQr(shareUrl);
  } else {
    qrDataUrl = "";
  }

  function scheduleTimer(fn, ms) {
    const id = setTimeout(() => {
      timers = timers.filter((t) => t !== id);
      fn();
    }, ms);
    timers.push(id);
  }

  async function generateQr(url) {
    if (!url) return;
    try {
      qrDataUrl = await QRCode.toDataURL(url, {
        width: 280,
        margin: 2,
        color: {
          dark: "#1e1714",
          light: "#fffef7",
        },
        errorCorrectionLevel: "M",
      });
    } catch (err) {
      console.error("[ShareLiveModal] QR generation failed:", err);
      qrDataUrl = "";
    }
  }

  function handleAvatarEvent(event) {
    localAvatar = event?.detail?.avatar || getOrCreateAvatar();
  }

  onMount(() => {
    localAvatar = getOrCreateAvatar();
    if ($isContributor) {
      lifespan = "year";
    }
    if (typeof window !== "undefined") {
      window.addEventListener("ziplist-avatar-changed", handleAvatarEvent);
    }
  });

  onDestroy(() => {
    if (unsubPresence) {
      unsubPresence();
      unsubPresence = null;
    }
    timers.forEach((id) => clearTimeout(id));
    timers = [];
    if (typeof window !== "undefined") {
      window.removeEventListener("ziplist-avatar-changed", handleAvatarEvent);
    }
  });

  async function beginRename() {
    nameDraft = localAvatar || "";
    editingName = true;
    soundService.select();
    hapticService.selection();
    await tick();
    nameInputEl?.focus();
    nameInputEl?.select?.();
  }

  function commitRename() {
    if (!editingName) return;
    localAvatar = setAvatarName(nameDraft);
    nameDraft = localAvatar;
    editingName = false;
    soundService.select();
  }

  function handleNameKeydown(event) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      editingName = false;
      nameDraft = localAvatar;
    }
  }

  function selectAccess(mode) {
    accessMode = mode;
    startError = "";
    soundService.select();
    hapticService.selection();
  }

  function selectLifespan(next) {
    if (next === "year" && !$isContributor) {
      soundService.locked();
      hapticService.selection();
      lifespan = "year";
      return;
    }
    lifespan = next;
    soundService.select();
    hapticService.selection();
  }

  async function handleStartClick() {
    if (!onStartLive || isStarting) return;
    if (accessMode === "passcode" && !passcodeInput.trim()) {
      startError = "Add a short passcode, or switch to Open link.";
      soundService.locked();
      return;
    }

    startError = "";
    isStarting = true;
    try {
      const effectiveLifespan =
        lifespan === "year" && !$isContributor ? "7d" : lifespan;
      const password =
        accessMode === "passcode" ? passcodeInput.trim() : null;
      const result = await onStartLive({
        password,
        lifespan: effectiveLifespan,
      });
      if (result?.ok) {
        isLive = true;
        shareUrl = result.shareUrl || shareUrl;
        syncPhrase = result.phrase || syncPhrase;
        livePasscode = password || "";
        passcodeInput = "";
      } else if (result?.error) {
        startError = result.error;
      }
    } finally {
      isStarting = false;
    }
  }

  async function handleCopyLink() {
    if (!shareUrl) return;
    const ok = await copyTextToClipboard(shareUrl);
    if (ok) {
      copiedLink = true;
      soundService.copySuccess({ force: true });
      hapticService.selection();
      scheduleTimer(() => (copiedLink = false), 2000);
    } else {
      soundService.locked({ force: true });
    }
  }

  async function handleNativeShare() {
    if (!shareUrl) return;
    if (canNativeShare) {
      try {
        await navigator.share({
          title: listName ? `${listName} · ZipList` : "Live ZipList",
          url: shareUrl,
        });
        soundService.copySuccess({ force: true });
        return;
      } catch (err) {
        if (err?.name === "AbortError") return;
      }
    }
    await handleCopyLink();
  }

  async function handleCopyPhrase() {
    if (!syncPhrase) return;
    const ok = await copyTextToClipboard(syncPhrase);
    if (ok) {
      copiedPhrase = true;
      soundService.copySuccess({ force: true });
      hapticService.selection();
      scheduleTimer(() => (copiedPhrase = false), 2000);
    }
  }

  async function handleCopyPasscode() {
    if (!livePasscode) return;
    const ok = await copyTextToClipboard(livePasscode);
    if (ok) {
      copiedPasscode = true;
      soundService.copySuccess({ force: true });
      hapticService.selection();
      scheduleTimer(() => (copiedPasscode = false), 2000);
    }
  }

  async function handleCopyPlainText() {
    if (!onCopyText) return;
    await onCopyText();
    copiedText = true;
    scheduleTimer(() => (copiedText = false), 2000);
  }

  function handleHeart() {
    if (!onSendHeart) return;
    onSendHeart();
    heartSent = true;
    scheduleTimer(() => (heartSent = false), 900);
  }

  async function handleEndLiveClick() {
    if (!onEndLive) return;
    await onEndLive();
    closeModal();
  }

  function openPassport() {
    closeModal();
    setTimeout(() => {
      window.dispatchEvent(
        new CustomEvent("ziplist-open-contributor", {
          detail: { reason: "live-lifespan" },
        }),
      );
    }, 180);
  }
</script>

<dialog
  id="share_live_modal"
  class="modal"
  aria-labelledby="share_live_modal_title"
  aria-modal="true"
>
  <div class="zl-modal-sm zl-modal-contained modal-box relative">
    <form method="dialog">
      <ModalCloseButton
        {closeModal}
        label="Close share modal"
        modalId="share_live_modal"
      />
    </form>

    <div
      class="zl-modal-scroll-area min-h-0 space-y-3 overflow-y-auto overflow-x-hidden pb-1 pr-0.5"
    >
      <!-- Header -->
      <div class="flex items-center gap-2 pr-10">
        <div class="share-mascot-badge shrink-0" aria-hidden="true">
          <ThemeMascot theme={$theme} size="22px" />
        </div>
        <div class="min-w-0">
          <h3
            id="share_live_modal_title"
            class="truncate text-lg font-black leading-tight tracking-tight text-[#1e1714]"
          >
            {isLive ? "Live Room" : "Share Live List"}
          </h3>
          <p class="truncate text-[11px] font-bold text-[#5c514a]">
            {#if isLive}
              {listName} · {effectiveParticipantCount}
              {effectiveParticipantCount === 1 ? "here" : "here"}
            {:else}
              Tick off "{listName}" together in real time
            {/if}
          </p>
        </div>
      </div>

      <!-- Editable Nickname Pill (Single source of truth) -->
      <div class="flex items-center justify-between gap-2">
        {#if editingName}
          <input
            bind:this={nameInputEl}
            bind:value={nameDraft}
            type="text"
            maxlength="36"
            autocomplete="off"
            class="share-name-input"
            aria-label="Your display name"
            on:blur={commitRename}
            on:keydown={handleNameKeydown}
          />
        {:else}
          <button
            type="button"
            class="share-identity-pill"
            on:click={beginRename}
            title="Tap to change your display name"
            aria-label={`Sharing as ${localAvatar}. Tap to rename.`}
          >
            <img
              src={passportFace ||
                ($avatarLibraryVersion >= 0 ? getAvatarImage(localAvatar) : "")}
              style="background-color: {getAvatarColor(localAvatar)}"
              alt=""
              aria-hidden="true"
            />
            <span class="truncate">{localAvatar}</span>
            <svg
              class="h-3.5 w-3.5 shrink-0 opacity-60"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
          </button>
        {/if}

        {#if isLive && onSendHeart}
          <button
            type="button"
            class="share-heart-btn"
            class:is-sent={heartSent}
            on:click={handleHeart}
            title="Send a heart to everyone here"
            aria-label="Send a heart to this live room"
          >
            <span aria-hidden="true">♥</span>
            <span>{heartSent ? "Sent" : "Heart"}</span>
          </button>
        {/if}
      </div>

      {#if isLive}
        <!-- LIVE ROOM VIEW -->
        <div class="live-passkey-card">
          {#if syncPhrase}
            <button
              type="button"
              class="live-phrase-row"
              on:click={handleCopyPhrase}
              title="Tap to copy 4-word room code"
              aria-label={`Room code ${syncPhrase}. Tap to copy.`}
            >
              <span class="live-dot-pulse" aria-hidden="true"></span>
              <code class="live-phrase-code">{syncPhrase}</code>
              <span class="live-phrase-hint">
                {copiedPhrase ? "✓" : "Copy"}
              </span>
            </button>
          {/if}

          <div class="live-qr-frame">
            {#if qrDataUrl}
              <img
                src={qrDataUrl}
                alt="QR code to join {listName}"
                class="h-full w-full rounded-lg object-contain"
              />
            {:else}
              <span class="text-xs font-bold text-[#5c514a]">
                Drawing QR...
              </span>
            {/if}
          </div>

          {#if livePasscode}
            <button
              type="button"
              class="live-passcode-row"
              on:click={handleCopyPasscode}
              title="Tap to copy room passcode"
            >
              <span class="text-[11px] font-bold uppercase tracking-wider opacity-70">
                Passcode
              </span>
              <code class="font-mono text-xs font-black">{livePasscode}</code>
              <span class="text-[11px] font-extrabold opacity-75">
                {copiedPasscode ? "✓" : "Copy"}
              </span>
            </button>
          {/if}
        </div>

        <!-- Primary Row: Copy Link + Share -->
        <div class="grid grid-cols-2 gap-2">
          <button
            type="button"
            class="share-primary-btn"
            class:is-copied={copiedLink}
            on:click={handleCopyLink}
          >
            {#if copiedLink}
              <span aria-hidden="true">✓</span>
              <span>Copied</span>
            {:else}
              <svg
                class="h-4 w-4 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.4"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path
                  d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"
                />
                <path
                  d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
                />
              </svg>
              <span>Copy Link</span>
            {/if}
          </button>

          <button
            type="button"
            class="share-secondary-btn"
            on:click={handleNativeShare}
          >
            <svg
              class="h-4 w-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
              <polyline points="16 6 12 2 8 6" />
              <line x1="12" x2="12" y1="2" y2="15" />
            </svg>
            <span>Share</span>
          </button>
        </div>

        <!-- Quiet Footer Row -->
        <div class="share-footer-links">
          <button
            type="button"
            class="share-quiet-link"
            on:click={handleCopyPlainText}
          >
            {copiedText ? "✓ Text copied" : "Copy Text"}
          </button>
          {#if canEndLive && onEndLive}
            <span class="opacity-35" aria-hidden="true">·</span>
            <button
              type="button"
              class="share-quiet-link is-caution"
              on:click={handleEndLiveClick}
            >
              End Live
            </button>
          {/if}
        </div>
      {:else}
        <!-- PRE-LIVE: SHARE LIVE LIST VIEW -->
        <div class="share-options-panel">
          <!-- Access Row -->
          <div class="share-option-row">
            <div class="min-w-0">
              <span class="share-row-label">Access</span>
            </div>
            <div class="share-seg" role="group" aria-label="Room access">
              <button
                type="button"
                class:chosen={accessMode === "open"}
                aria-pressed={accessMode === "open"}
                on:click={() => selectAccess("open")}
              >
                Open link
              </button>
              <button
                type="button"
                class:chosen={accessMode === "passcode"}
                aria-pressed={accessMode === "passcode"}
                on:click={() => selectAccess("passcode")}
              >
                Passcode
              </button>
            </div>
          </div>

          {#if accessMode === "passcode"}
            <div class="pb-2">
              <input
                type="text"
                bind:value={passcodeInput}
                maxlength="40"
                autocomplete="off"
                placeholder="Short passcode (e.g. kiwi42)"
                aria-label="Room passcode"
                class="share-passcode-input"
                on:input={() => (startError = "")}
              />
            </div>
          {/if}

          <!-- Lifespan Row -->
          <div class="share-option-row">
            <div class="min-w-0">
              <span class="share-row-label">Open for</span>
            </div>
            <div class="share-seg" role="group" aria-label="Room lifespan">
              <button
                type="button"
                class:chosen={lifespan === "24h"}
                aria-pressed={lifespan === "24h"}
                on:click={() => selectLifespan("24h")}
              >
                24h
              </button>
              <button
                type="button"
                class:chosen={lifespan === "7d"}
                aria-pressed={lifespan === "7d"}
                on:click={() => selectLifespan("7d")}
              >
                7 days
              </button>
              <button
                type="button"
                class:chosen={lifespan === "year"}
                aria-pressed={lifespan === "year"}
                on:click={() => selectLifespan("year")}
                title={$isContributor
                  ? "Keep open up to 1 year"
                  : "1 year with ZipList Passport"}
              >
                Keep open
              </button>
            </div>
          </div>

          {#if lifespan === "year" && !$isContributor}
            <p class="pb-1.5 text-[11px] font-bold text-[#5c514a]">
              Free rooms stay open 7 days.
              <button
                type="button"
                class="underline underline-offset-2 text-[#1e1714]"
                on:click={openPassport}
              >
                Passport keeps them open a year.
              </button>
            </p>
          {/if}
        </div>

        {#if startError}
          <p class="share-error-note" role="alert">{startError}</p>
        {/if}

        {#if liveFeatureAvailable}
          <button
            type="button"
            class="share-primary-btn w-full"
            disabled={isStarting}
            aria-busy={isStarting}
            on:click={handleStartClick}
          >
            <svg
              class="h-4 w-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="2.5" fill="currentColor" />
              <path d="M16.24 7.76a6 6 0 0 1 0 8.49" />
              <path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
            </svg>
            <span>{isStarting ? "Starting..." : "Start Live List"}</span>
          </button>
        {:else}
          <p class="text-center text-xs font-bold text-[#5c514a]">
            Live rooms are offline right now. Copy as plain text still works.
          </p>
        {/if}

        <div class="share-footer-links">
          <button
            type="button"
            class="share-quiet-link"
            on:click={handleCopyPlainText}
          >
            {copiedText ? "✓ Copied as plain text" : "Copy as plain text"}
          </button>
        </div>
      {/if}
    </div>
  </div>

  <button
    type="button"
    class="modal-backdrop"
    on:click={closeModal}
    on:keydown={(e) => e.key === "Enter" && closeModal()}
    aria-label="Close share modal"
  ></button>
</dialog>

<style>
  .share-mascot-badge {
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

  .share-identity-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
    max-width: 100%;
    min-height: 40px;
    padding: 0.25rem 0.75rem 0.25rem 0.35rem;
    border-radius: 9999px;
    border: 2px solid #1e1714;
    background: #fffef7;
    color: #1e1714;
    font-size: 0.8rem;
    font-weight: 800;
    box-shadow: 1.5px 1.5px 0 #1e1714;
    cursor: pointer;
    transition:
      transform 0.14s cubic-bezier(0.34, 1.56, 0.64, 1),
      box-shadow 0.14s ease,
      background-color 0.14s ease;
  }

  .share-identity-pill:hover {
    background: #fbf1e4;
    transform: translateY(-1px);
    box-shadow: 2.5px 2.5px 0 #1e1714;
  }

  .share-identity-pill img {
    width: 26px;
    height: 26px;
    border-radius: 9999px;
    border: 1.5px solid #1e1714;
    flex-shrink: 0;
  }

  .share-name-input {
    flex: 1;
    min-width: 0;
    min-height: 40px;
    padding: 0.35rem 0.75rem;
    border-radius: 9999px;
    border: 2px solid #1e1714 !important;
    background: #fffef7 !important;
    color: #1e1714;
    font-size: 0.85rem;
    font-weight: 800;
    box-shadow: 2px 2px 0 #1e1714 !important;
    outline: none !important;
  }

  .share-heart-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    min-height: 40px;
    padding: 0.25rem 0.75rem;
    border-radius: 9999px;
    border: 2px solid #1e1714;
    background: #fffef7;
    color: #1e1714;
    font-size: 0.78rem;
    font-weight: 800;
    box-shadow: 1.5px 1.5px 0 #1e1714;
    cursor: pointer;
    flex-shrink: 0;
    white-space: nowrap;
    transition:
      transform 0.15s cubic-bezier(0.34, 1.56, 0.64, 1),
      background-color 0.15s ease;
  }

  .share-heart-btn:hover,
  .share-heart-btn.is-sent {
    background: color-mix(in srgb, var(--zl-pass-color, #ff6ac2) 28%, #fffef7);
    transform: translateY(-1px);
  }

  .share-options-panel {
    border: 2px solid color-mix(in srgb, var(--zl-vibe-caret, #f472b6) 40%, #1e1714);
    border-radius: 1rem;
    background: #fffdf5;
    padding: 0.25rem 0.75rem;
  }

  .share-option-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    min-height: 48px;
    padding: 0.35rem 0;
  }

  .share-option-row + .share-option-row {
    border-top: 1px solid rgba(30, 23, 20, 0.1);
  }

  .share-row-label {
    font-size: 0.8rem;
    font-weight: 900;
    color: #1e1714;
    white-space: nowrap;
  }

  .share-seg {
    display: inline-flex;
    padding: 2px;
    border-radius: 0.75rem;
    border: 2px solid #1e1714;
    background: #fffef7;
    box-shadow: 1.5px 1.5px 0 #1e1714;
  }

  .share-seg button {
    min-height: 32px;
    padding: 0.2rem 0.55rem;
    border: 0;
    border-radius: 0.55rem;
    background: transparent;
    color: #3a2f2a;
    font-size: 0.73rem;
    font-weight: 800;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color 0.14s ease,
      color 0.14s ease;
  }

  .share-seg button.chosen {
    background: var(--zl-vibe-control-bg, #ffb000);
    color: #1e1714;
    box-shadow: inset 0 0 0 1.5px #1e1714;
  }

  .share-passcode-input {
    width: 100%;
    min-height: 42px;
    padding: 0.45rem 0.75rem;
    border-radius: 0.75rem;
    border: 2px solid #1e1714 !important;
    background: #fffef7 !important;
    color: #1e1714;
    font-family: "Space Mono", monospace;
    font-size: 0.85rem;
    font-weight: 800;
    box-shadow: 1.5px 1.5px 0 #1e1714 !important;
    outline: none !important;
  }

  .share-passcode-input::placeholder {
    color: #7d7269;
    font-weight: 600;
  }

  .share-error-note {
    margin: 0;
    padding: 0.45rem 0.7rem;
    border-radius: 0.75rem;
    border: 1.5px solid #1e1714;
    background: color-mix(in srgb, #ff8a7a 26%, #fffef7);
    color: #1e1714;
    font-size: 0.76rem;
    font-weight: 800;
  }

  .live-passkey-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.65rem;
    padding: 0.8rem;
    border-radius: 1.15rem;
    border: 2px solid #1e1714;
    background: #fbf1e4;
    box-shadow: 2.5px 2.5px 0 #1e1714;
  }

  .live-phrase-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.45rem;
    width: 100%;
    min-height: 40px;
    padding: 0.35rem 0.7rem;
    border-radius: 0.75rem;
    border: 2px solid #1e1714;
    background: #fffef7;
    color: #1e1714;
    cursor: pointer;
    box-shadow: 1.5px 1.5px 0 #1e1714;
    transition:
      transform 0.14s cubic-bezier(0.34, 1.56, 0.64, 1),
      box-shadow 0.14s ease;
  }

  .live-phrase-row:hover {
    transform: translateY(-1px);
    box-shadow: 2.5px 2.5px 0 #1e1714;
  }

  .live-dot-pulse {
    width: 8px;
    height: 8px;
    border-radius: 9999px;
    flex-shrink: 0;
    background: var(--zl-vibe-check-color, #ff5ca8);
    box-shadow: 0 0 0 3px
      color-mix(in srgb, var(--zl-vibe-check-color, #ff5ca8) 25%, transparent);
  }

  .live-phrase-code {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
    font-family: "Space Mono", monospace;
    font-size: 0.78rem;
    font-weight: 800;
    color: #1e1714;
  }

  .live-phrase-hint {
    flex-shrink: 0;
    font-size: 0.72rem;
    font-weight: 900;
    color: #3a2f2a;
  }

  .live-qr-frame {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 11.5rem;
    height: 11.5rem;
    padding: 0.55rem;
    border-radius: 1rem;
    border: 2px solid #1e1714;
    background: #fffef7;
    box-shadow: 2px 2px 0 #1e1714;
  }

  .live-passcode-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    width: 100%;
    padding: 0.35rem 0.7rem;
    border-radius: 0.75rem;
    border: 1.5px dashed rgba(30, 23, 20, 0.45);
    background: #fffef7;
    color: #1e1714;
    cursor: pointer;
  }

  .share-primary-btn,
  .share-secondary-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    min-height: 46px;
    padding: 0.55rem 0.9rem;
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

  .share-primary-btn {
    background: var(--zl-cta-color, #ffb000);
  }

  .share-primary-btn.is-copied {
    background: color-mix(in srgb, #52c785 42%, #fffef7);
  }

  .share-secondary-btn {
    background: #fffef7;
  }

  .share-primary-btn:hover:not(:disabled),
  .share-secondary-btn:hover:not(:disabled) {
    transform: translateY(-1px);
    box-shadow: 3.5px 3.5px 0 #1e1714;
  }

  .share-primary-btn:active:not(:disabled),
  .share-secondary-btn:active:not(:disabled) {
    transform: translateY(1px);
    box-shadow: 1px 1px 0 #1e1714;
  }

  .share-primary-btn:disabled {
    opacity: 0.55;
    box-shadow: none;
    cursor: not-allowed;
  }

  .share-footer-links {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.65rem;
    padding-top: 0.15rem;
  }

  .share-quiet-link {
    min-height: 36px;
    padding: 0.2rem 0.4rem;
    border: 0;
    background: transparent;
    color: #3a2f2a;
    font-size: 0.78rem;
    font-weight: 800;
    text-decoration: underline;
    text-underline-offset: 0.2em;
    cursor: pointer;
    white-space: nowrap;
  }

  .share-quiet-link:hover {
    color: #1e1714;
  }

  .share-quiet-link.is-caution {
    color: var(--zl-caution-ink, #8f3a28);
  }
</style>
