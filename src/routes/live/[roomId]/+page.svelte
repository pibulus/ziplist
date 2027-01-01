<script>
  import { onMount, onDestroy, tick } from "svelte";
  import { get } from "svelte/store";
  import { page } from "$app/stores";
  import { goto } from "$app/navigation";
  import { listsStore } from "$lib/services/lists/listsStore";
  import {
    connectToLive,
    disconnectFromLive,
  } from "$lib/services/realtime/liveListsService";
  import { getOrCreateAvatar } from "$lib/services/realtime/avatarService";
  import { firstVisitService } from "$lib/services/first-visit/firstVisitService.js";
  import {
    rememberSharedList,
    forgetSharedList,
  } from "$lib/services/realtime/savedSharedLists.js";
  import SingleList from "$lib/components/list/SingleList.svelte";
  import BrandMark from "$lib/components/ui/BrandMark.svelte";
  import PermissionError from "$lib/components/mainPage/audio-transcript/PermissionError.svelte";
  import RecordButtonWithTimer from "$lib/components/mainPage/audio-transcript/RecordButtonWithTimer.svelte";
  import VoiceStatusCard from "$lib/components/mainPage/audio-transcript/VoiceStatusCard.svelte";
  import {
    ShareLiveModal,
    PasteListModal,
  } from "$lib/components/mainPage/modals";
  import { modalService } from "$lib/services/modals/modalService";
  import { soundService } from "$lib/services/infrastructure";
  import { AudioStates } from "$lib/services/audio/audioStates";
  import {
    audioRecorderService,
    recorderUiState,
  } from "$lib/services/audio/audioRecorderService";
  import {
    audioState,
    audioActions,
    uiState,
    uiActions,
    isRecording,
    isTranscribing,
    recordingDuration,
    transcriptionProgress,
  } from "$lib/services/infrastructure/stores";
  import { fade, fly } from "svelte/transition";

  // Get room ID from URL
  $: roomId = $page.params.roomId;
  $: password = readRoomPassword($page.url);

  function readRoomPassword(url) {
    const hashParams = new URLSearchParams((url.hash || "").replace(/^#/, ""));
    return hashParams.get("pwd") || url.searchParams.get("pwd");
  }

  function stripPasswordFromAddressBar() {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    let changed = false;
    if (url.searchParams.has("pwd")) {
      url.searchParams.delete("pwd");
      changed = true;
    }
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
    if (hashParams.has("pwd")) {
      hashParams.delete("pwd");
      const nextHash = hashParams.toString();
      url.hash = nextHash ? `#${nextHash}` : "";
      changed = true;
    }
    if (changed) {
      window.history.replaceState(
        {},
        document.title,
        url.pathname + (url.search || "") + (url.hash || ""),
      );
    }
  }

  let isLoading = true;
  let error = null;
  let errorCode = null;
  let listId = null;
  let avatar = "";
  let keepError = "";
  let linkSaved = false;
  let passcodeAttempt = "";
  let passcodeSubmitting = false;
  let passcodeError = "";
  let showShareModal = false;
  let shareModalProps = {};
  let showPasteModal = false;
  let pasteModalProps = {};
  let pasteModalRef = null;
  let ContributorModal = null;
  let contributorModalPromise = null;
  let openingContributorModal = false;
  let contributorReason = "";
  const arrivalDuration = () =>
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? 0
      : 220;

  // A guest's placeholder id is minted as `live_<roomId>`; an owner reopening
  // their own link binds to their real list instead. Only guests get a "keep".
  $: isGuest = !!listId && listId.startsWith("live_");
  $: recordButtonDisabled =
    !$isRecording &&
    ($recorderUiState.isStartingRecording ||
      $isTranscribing ||
      !audioRecorderService.isStartableAudioState($audioState.state));

  function closePermissionError() {
    soundService.close();
    uiActions.setPermissionError(false);
    uiActions.clearErrorMessage();
    if (get(audioState).state === AudioStates.PERMISSION_DENIED) {
      audioActions.updateState(AudioStates.IDLE);
    }
  }

  function handleKeepList() {
    if (!listId) return;
    const result = listsStore.keepSharedList(listId);
    if (result.ok) {
      // The saved list is now the active one back home; leaving the room also
      // discards the placeholder (onDestroy), which keepSharedList already
      // replaced with a permanent copy.
      goto("/");
    } else {
      keepError = result.message || "Could not keep that list.";
    }
  }

  function handleOpenShare(event) {
    shareModalProps = {
      ...(event?.detail || {}),
      shareUrl:
        event?.detail?.shareUrl ||
        (typeof window !== "undefined" ? window.location.href : ""),
      isLive: true,
      canEndLive: !isGuest,
    };
    showShareModal = true;
    setTimeout(() => {
      soundService.open();
      modalService.openModal("share_live_modal");
    }, 10);
  }

  function handleCloseShare() {
    soundService.close();
    modalService.closeModal();
    showShareModal = false;
  }

  function handleOpenPaste(event) {
    pasteModalProps = { ...(event?.detail || {}) };
    showPasteModal = true;
    setTimeout(() => {
      soundService.open();
      modalService.openModal("paste_list_modal");
      pasteModalRef?.focusTextarea?.();
    }, 10);
  }

  function handleClosePaste() {
    soundService.close();
    modalService.closeModal();
    showPasteModal = false;
  }

  function loadContributorModal() {
    if (ContributorModal) return Promise.resolve(ContributorModal);
    if (!contributorModalPromise) {
      contributorModalPromise =
        import("$lib/components/mainPage/modals/ContributorModal.svelte")
          .then((module) => {
            ContributorModal = module.default;
            return ContributorModal;
          })
          .catch((err) => {
            contributorModalPromise = null;
            throw err;
          });
    }
    return contributorModalPromise;
  }

  async function handleOpenContributor(event) {
    contributorReason = event?.detail?.reason || "";
    if (openingContributorModal) return;

    openingContributorModal = true;
    try {
      if (
        modalService.isModalOpen() &&
        modalService.activeModal?.id !== "contributor_modal"
      ) {
        modalService.closeModal();
        await new Promise((resolve) => setTimeout(resolve, 170));
        showShareModal = false;
        showPasteModal = false;
      }
      await loadContributorModal();
    } catch (err) {
      console.error("Error loading ContributorModal in live room:", err);
      if (typeof window !== "undefined") {
        // Never navigate away from a live room (would discard guest state under lie-fi).
        window.dispatchEvent(
          new CustomEvent("ziplist:toast", {
            detail: {
              message:
                navigator.onLine === false
                  ? "Offline — reconnect to open Passport."
                  : "Passport needs a moment — tap again shortly.",
              type: "warning",
            },
          }),
        );
      }
      return;
    } finally {
      openingContributorModal = false;
    }

    await tick();
    if (
      typeof document !== "undefined" &&
      !document.getElementById("contributor_modal")
    ) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    window.dispatchEvent(new CustomEvent("ziplist-contributor-modal-opened"));
    soundService.open();
    modalService.openModal("contributor_modal");
  }

  function handleCloseContributor() {
    soundService.close();
    modalService.closeModal();
  }

  async function joinRoom(pwd = null) {
    const owned = get(listsStore).lists.find((l) => l.liveRoomId === roomId);
    listId = owned?.id ?? `live_${roomId}`;

    await connectToLive(listId, roomId, pwd);

    isLoading = false;
    error = null;
    errorCode = null;
    passcodeError = "";

    listsStore.setActiveList(listId);
    if (listId.startsWith("live_") && !pwd) {
      const shared = get(listsStore).lists.find((list) => list.id === listId);
      linkSaved = rememberSharedList({
        roomId,
        name: shared?.name,
        color: shared?.primaryColor,
      });
    }
    firstVisitService.markIntroAsSeen();
  }

  async function handlePasscodeSubmit() {
    const clean = passcodeAttempt.trim();
    if (!clean || passcodeSubmitting) return;
    passcodeSubmitting = true;
    passcodeError = "";
    try {
      await joinRoom(clean);
    } catch (err) {
      errorCode = err.code || "wrong_password";
      passcodeError =
        err.code === "wrong_password"
          ? "That passcode didn't match. Try again."
          : err.message || "Could not join just now.";
      soundService.locked();
    } finally {
      passcodeSubmitting = false;
    }
  }

  onMount(async () => {
    avatar = getOrCreateAvatar();
    window.addEventListener("ziplist-open-share", handleOpenShare);
    window.addEventListener("ziplist-open-paste", handleOpenPaste);
    window.addEventListener("ziplist-open-contributor", handleOpenContributor);

    const initialPassword = password;
    stripPasswordFromAddressBar();
    try {
      await joinRoom(initialPassword);
    } catch (err) {
      errorCode = err.code || null;
      if (errorCode === "room_expired" || errorCode === "room_not_found") {
        forgetSharedList(roomId);
      }
      if (errorCode === "room_expired") {
        console.info("Live list room has expired:", roomId);
      } else if (errorCode !== "wrong_password") {
        console.error("Failed to join live list:", err);
      }
      error = err.message || "That live link needs one more try.";
      isLoading = false;
    }
  });

  onDestroy(() => {
    audioRecorderService.teardown();
    if (typeof window !== "undefined") {
      window.removeEventListener("ziplist-open-share", handleOpenShare);
      window.removeEventListener("ziplist-open-paste", handleOpenPaste);
      window.removeEventListener(
        "ziplist-open-contributor",
        handleOpenContributor,
      );
    }
    if (listId) {
      // Leaving a room you were visiting shouldn't leave a list behind.
      disconnectFromLive(listId, { discardGuestList: true });
    }
  });
</script>

<svelte:head>
  <title>Someone saved you a spot | ZipList</title>
  <meta
    name="description"
    content="Hop into a shared list and tick things off together, live."
  />
  <meta name="robots" content="noindex, nofollow, noarchive" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="ZipList" />
  <meta property="og:locale" content="en_US" />
  <meta property="og:url" content={`https://ziplist.app/live/${roomId}`} />
  <meta property="og:title" content="Someone saved you a spot on their list" />
  <meta
    property="og:description"
    content="Add items and tick together. No account."
  />
  <meta property="og:image" content="https://ziplist.app/og-card.png" />
  <meta
    property="og:image:secure_url"
    content="https://ziplist.app/og-card.png"
  />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:image:alt" content="ZipList shared list" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:url" content={`https://ziplist.app/live/${roomId}`} />
  <meta name="twitter:title" content="Someone saved you a spot on their list" />
  <meta
    name="twitter:description"
    content="Add items and tick together. No account."
  />
  <meta name="twitter:image" content="https://ziplist.app/og-card.png" />
  <meta name="twitter:image:alt" content="ZipList shared list" />
</svelte:head>

<div class="live-join-container">
  {#if isLoading}
    <div class="loading-state" role="status" aria-live="polite" in:fade>
      <div class="spinner" aria-hidden="true"></div>
      <h2>Opening shared list...</h2>
      <p>Connected as <strong>{avatar}</strong></p>
    </div>
  {:else if errorCode === "wrong_password"}
    <div class="live-brand-row">
      <BrandMark />
    </div>
    <form
      class="passcode-card"
      on:submit|preventDefault={handlePasscodeSubmit}
      in:fly={{ y: 16 }}
    >
      <h2>Passcode needed</h2>
      <p>Enter the room passcode to join this shared list.</p>
      <input
        type="text"
        bind:value={passcodeAttempt}
        placeholder="Room passcode..."
        autocomplete="off"
        aria-label="Room passcode"
        class="passcode-field"
        disabled={passcodeSubmitting}
      />
      {#if passcodeError}
        <p class="passcode-error" role="alert">{passcodeError}</p>
      {/if}
      <button
        type="submit"
        class="passcode-submit btn-primary"
        disabled={!passcodeAttempt.trim() || passcodeSubmitting}
      >
        {passcodeSubmitting ? "Joining..." : "Join list"}
      </button>
    </form>
  {:else if error}
    <div class="live-brand-row">
      <BrandMark />
    </div>
    <div
      class="error-state"
      class:popped-state={errorCode === "room_expired"}
      role="alert"
      in:fly={{ y: 20 }}
    >
      <div class="error-icon" aria-hidden="true">
        {errorCode === "room_expired" ? "✦" : "!"}
      </div>
      <h2>
        {errorCode === "room_expired"
          ? "This shared link has expired"
          : "Shared link needs another try"}
      </h2>
      <p>
        {errorCode === "room_expired"
          ? "The shared link has gone quiet. Local lists are still here."
          : error}
      </p>
      <button type="button" class="btn-primary" on:click={() => goto("/")}>
        {errorCode === "room_expired" ? "Start Fresh" : "Go Home"}
      </button>
    </div>
  {:else}
    <div class="live-connected" in:fly={{ y: 8, duration: arrivalDuration() }}>
      <span class="live-status-sr" role="status" aria-live="polite">
        Shared list is connected.
      </span>
      <div class="live-brand-row live-brand-actions">
        <BrandMark />
        {#if isGuest}
          <a class="make-list-link" href="/">Make a list ↗</a>
        {/if}
      </div>
      <div class="live-recorder-row">
        <RecordButtonWithTimer
          recording={$isRecording}
          transcribing={$isTranscribing}
          disabled={recordButtonDisabled}
          recordingDuration={$recordingDuration}
          progress={$transcriptionProgress}
          on:click={() => audioRecorderService.toggleRecording()}
          on:discard={() => audioRecorderService.discardActiveRecording()}
          on:holdstart={() => audioRecorderService.handleHoldStart()}
          on:holdend={() => audioRecorderService.handleHoldEnd()}
        />
      </div>
      {#if $uiState.showPermissionError || $audioState.state === AudioStates.PERMISSION_DENIED}
        <div class="mb-3" transition:fade={{ duration: 180 }}>
          <PermissionError on:close={closePermissionError} />
        </div>
      {:else if !$isTranscribing && ($recorderUiState.statusMessage || $recorderUiState.hasRetryBlob)}
        <VoiceStatusCard
          message={$recorderUiState.statusMessage ||
            "Nothing came out of that one. Another listen?"}
          canRetry={$recorderUiState.hasRetryBlob}
          isRetrying={$recorderUiState.isRetrying}
          isError={$recorderUiState.isError}
          on:retry={() => audioRecorderService.retryLastTranscription()}
          on:dismiss={() => audioRecorderService.dismissRetry()}
        />
      {:else if $uiState.errorMessage}
        <VoiceStatusCard
          message={$uiState.errorMessage}
          canRetry={false}
          isError={true}
          on:dismiss={uiActions.clearErrorMessage}
        />
      {/if}
      <SingleList {listId} showListManagement={false} />
      <div class="live-actions">
        {#if isGuest}
          <button type="button" class="btn-keep" on:click={handleKeepList}>
            Save a copy
          </button>
          <p class="keep-note">A local copy, separate from this shared list.</p>
          {#if keepError}
            <p class="keep-error" role="alert">{keepError}</p>
          {/if}
        {/if}
        <a class="live-hook" href="/">
          {isGuest ? "My lists" : "Back to my lists"}
          <span aria-hidden="true">→</span>
        </a>
        {#if linkSaved}
          <p class="shared-return">Shared link saved here for later visits.</p>
        {:else if isGuest}
          <p class="shared-return">Bookmark this link to return later.</p>
        {/if}
      </div>
    </div>
  {/if}
</div>

{#if showShareModal}
  <ShareLiveModal
    closeModal={handleCloseShare}
    on:close={handleCloseShare}
    {...shareModalProps}
  />
{/if}

{#if showPasteModal}
  <PasteListModal
    bind:this={pasteModalRef}
    closeModal={handleClosePaste}
    on:close={handleClosePaste}
    {...pasteModalProps}
  />
{/if}

{#if ContributorModal}
  <svelte:component
    this={ContributorModal}
    reason={contributorReason}
    closeModal={handleCloseContributor}
    on:close={handleCloseContributor}
  />
{/if}

<style>
  .live-join-container {
    width: 100%;
    max-width: 600px;
    margin: 0 auto;
    padding: 1rem;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }

  .live-connected {
    width: 100%;
  }

  /* The cream ground is the brand's constant — live rooms are no
     exception (without this the page fell through to the dark html bg). */
  :global(body:has(.live-join-container)) {
    background-color: #fff6e6;
    background-image: radial-gradient(
      circle at 50% 35%,
      #fff8ed 0%,
      #fff6e6 52%,
      #fff3df 82%,
      #ffefda 100%
    );
  }

  .loading-state,
  .error-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 3rem 2rem;
    min-height: 60vh;
  }

  .spinner {
    width: 48px;
    height: 48px;
    border: 4px solid rgba(255, 176, 0, 0.22);
    border-top-color: #ffb000;
    border-radius: 50%;
    animation: spin 1s linear infinite;
    margin-bottom: 1.5rem;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .loading-state h2,
  .error-state h2 {
    font-family: "Space Mono", monospace;
    font-size: 1.5rem;
    margin-bottom: 0.5rem;
    color: #111827;
  }

  .loading-state p,
  .error-state p {
    font-family: "Space Mono", monospace;
    color: #4b5563;
    margin-bottom: 1rem;
  }

  .error-icon {
    align-items: center;
    background: rgba(255, 255, 255, 0.82);
    border: 2px solid rgba(255, 176, 0, 0.42);
    border-radius: 24px;
    box-shadow:
      0 10px 24px rgba(255, 176, 0, 0.16),
      inset 0 0 0 2px rgba(255, 255, 255, 0.72);
    color: #c26d00;
    display: inline-flex;
    font-size: 2.6rem;
    height: 5rem;
    justify-content: center;
    margin-bottom: 1rem;
    width: 5rem;
  }

  .popped-state {
    background:
      radial-gradient(
        circle at 50% 16%,
        rgba(255, 176, 0, 0.2),
        transparent 34%
      ),
      rgba(255, 255, 255, 0.88);
    border: 2px dashed rgba(255, 176, 0, 0.32);
    border-radius: 28px;
  }

  .popped-state h2 {
    color: #252525;
  }

  .popped-state p {
    color: #5e5140;
  }

  .btn-primary {
    background: var(--zl-cta-color, #ffb000);
    color: #111111;
    border: none;
    border-radius: 16px;
    padding: 0.75rem 1.5rem;
    font-family: "Space Mono", monospace;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.25s cubic-bezier(0.2, 0.8, 0.2, 1);
    box-shadow: 0 3px 8px rgba(var(--zl-primary-color-rgb, 255, 176, 0), 0.24);
  }

  .btn-primary:hover {
    transform: translateY(-2px);
    filter: saturate(1.08) brightness(1.04);
    box-shadow: 0 4px 12px rgba(var(--zl-primary-color-rgb, 255, 176, 0), 0.35);
  }

  .live-brand-row {
    width: 100%;
    max-width: min(540px, calc(100vw - 2rem));
    margin: 0.5rem auto 0.75rem;
    padding-inline: 0.35rem;
  }

  .live-brand-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .make-list-link {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    min-height: 44px;
    padding: 0.3rem 0.6rem;
    border: 2px solid #1e1714;
    border-radius: 999px;
    background: #fbf1e4;
    color: #1e1714;
    font-size: 0.72rem;
    font-weight: 900;
    text-decoration: none;
    box-shadow: 2px 2px 0 #1e1714;
  }

  .live-recorder-row {
    display: flex;
    justify-content: center;
    margin: 0 auto 1.25rem;
    width: 100%;
    max-width: min(540px, calc(100vw - 2rem));
  }

  /* Desktop: not a stretched phone — give the centered column real top
     breathing room and a calmer rhythm between letterhead, welcome, card. */
  @media (min-width: 720px) {
    .live-join-container {
      padding-top: 3rem;
      max-width: 640px;
    }

    .live-brand-row {
      margin-bottom: 1.5rem;
    }
  }

  /* Guest welcome — gives the room a sense of place instead of a bare
     card. Warm badge + one plain line about what "live" means here. */

  .live-actions {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.75rem;
  }

  .btn-keep {
    background: var(--zl-cta-color, #ffb000);
    color: #1e1714;
    border: none;
    border-radius: 999px;
    padding: 0.7rem 1.6rem;
    font-family: "Space Mono", monospace;
    font-weight: 700;
    font-size: 0.95rem;
    cursor: pointer;
    transition: all 0.25s cubic-bezier(0.2, 0.8, 0.2, 1);
    box-shadow: 0 3px 8px rgba(var(--zl-primary-color-rgb, 255, 176, 0), 0.24);
  }

  .btn-keep:hover {
    transform: translateY(-2px);
    filter: saturate(1.08) brightness(1.04);
    box-shadow: 0 4px 12px rgba(var(--zl-primary-color-rgb, 255, 176, 0), 0.35);
  }

  .btn-keep:active {
    transform: scale(0.96);
  }

  .keep-error {
    margin: 0;
    font-family: "Space Mono", monospace;
    font-size: 0.8rem;
    color: var(--zl-text-color-secondary, #666);
    text-align: center;
  }

  .keep-note,
  .shared-return {
    margin: 0;
    text-align: center;
    color: #525252;
    font-size: 0.78rem;
    line-height: 1.35;
  }

  .shared-return {
    margin-bottom: 1rem;
  }

  .live-hook {
    align-self: center;
    margin-top: 0.5rem;
    font-family: "Space Mono", monospace;
    font-size: 0.85rem;
    font-weight: 700;
    color: var(--zl-text-color-secondary, #666);
    text-decoration: none;
    padding: 0.5rem 0.85rem;
    border-radius: 999px;
    transition: all 0.2s ease;
  }

  .live-hook:hover,
  .live-hook:focus-visible {
    color: var(--zl-text-color-primary, #444);
    background: rgba(var(--zl-primary-color-rgb, 255, 176, 0), 0.12);
    outline: none;
  }

  .live-status-sr {
    border: 0;
    clip: rect(0, 0, 0, 0);
    height: 1px;
    margin: -1px;
    overflow: hidden;
    padding: 0;
    position: absolute;
    white-space: nowrap;
    width: 1px;
  }

  .passcode-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    width: min(100%, 24rem);
    margin: 2rem auto;
    padding: 1.5rem;
    border: 2px solid #1e1714;
    border-radius: 1.5rem;
    background: #fffef7;
    box-shadow: 4px 4px 0 #1e1714;
    text-align: center;
  }

  .passcode-card h2 {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 900;
    color: #1e1714;
  }

  .passcode-card p {
    margin: 0;
    font-size: 0.85rem;
    font-weight: 600;
    color: #5c514a;
  }

  .passcode-field {
    width: 100%;
    min-height: 46px;
    padding: 0.55rem 0.9rem;
    border: 2px solid #1e1714 !important;
    border-radius: 0.875rem;
    background: #fbf1e4 !important;
    color: #1e1714;
    font-family: "Space Mono", monospace;
    font-size: 0.95rem;
    font-weight: 800;
    text-align: center;
    box-shadow: 2px 2px 0 #1e1714 !important;
    outline: none !important;
  }

  .passcode-error {
    color: #8f3a28 !important;
    font-weight: 800 !important;
  }

  .passcode-submit {
    width: 100%;
    border: 2px solid #1e1714;
    box-shadow: 2.5px 2.5px 0 #1e1714;
  }

  @media (max-width: 480px) {
    .live-join-container {
      padding: 0.7rem;
    }
  }
</style>
