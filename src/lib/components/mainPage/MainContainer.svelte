<script>
  import { onMount, onDestroy, tick } from "svelte";
  import { get } from "svelte/store";
  import { browser } from "$app/environment";
  import ContentContainer from "./ContentContainer.svelte";
  import FooterComponent from "./FooterComponent.svelte";
  import { geminiService } from "$lib/services/transcription/geminiService";
  import { modalService } from "$lib/services/modals";
  import { wireTypewriterGlobally } from "$lib/services/infrastructure/typewriterWiring";
  import { firstVisitService } from "$lib/services/first-visit";
  import { pwaService } from "$lib/services/pwa";
  import {
    isRecording,
    isTranscribing,
    transcriptionProgress,
    recordingDuration,
    audioState,
    audioActions,
    uiState,
    uiActions,
  } from "$lib/services/infrastructure/stores.js";
  import { AudioStates } from "$lib/services/audio/audioStates.js";
  import {
    audioRecorderService,
    recorderUiState,
  } from "$lib/services/audio/audioRecorderService.js";
  import { PageLayout } from "$lib/components/layout";
  import { listFirstMode } from "$lib";
  import { listsStore } from "$lib/services/lists/listsStore";
  import { soundService } from "$lib/services/infrastructure/soundService";
  import SwipeableLists from "../list/SwipeableLists.svelte";
  import PermissionError from "./audio-transcript/PermissionError.svelte";
  import RecordButtonWithTimer from "./audio-transcript/RecordButtonWithTimer.svelte";
  import { fade } from "svelte/transition";

  import { AboutModal, IntroModal } from "./modals";

  const LAUNCH_RECORD_ACTION = "record";

  // Lazy load settings modal - only import when needed
  let SettingsModal;
  let loadingSettingsModal = false;

  // Lazy load contributor modal - shared promise avoids dropping clicks during preload
  let ContributorModal;
  let contributorModalPromise = null;
  let openingContributorModal = false;

  // Lazy load Share / Live Room modal
  let ShareLiveModal;
  let loadingShareModal = false;
  let shareModalProps = {};
  let shareModalMountKey = 0;

  // Lazy load Paste list modal
  let PasteListModal;
  let pasteModalInstance = null;
  let loadingPasteModal = false;
  let pasteModalProps = {};

  let speechModelPreloaded = false;
  let preloadCleanup = null;
  let settingsModalPreloadTimeout = null;
  let autoRecordTimeout = null;
  let postTranscriptionScrollTimeout = null;

  // Modal functions
  function showAboutModal() {
    soundService.open();
    modalService.openModal("about_modal");
  }

  async function openSettingsModal() {
    // First, ensure any open dialogs are closed
    if (
      modalService.isModalOpen() &&
      modalService.activeModal?.id !== "settings_modal"
    ) {
      modalService.closeModal();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Check if we're already loading the modal
    if (loadingSettingsModal) {
      return;
    }

    // Dynamically import the SettingsModal component if not already loaded
    if (!SettingsModal) {
      loadingSettingsModal = true;

      try {
        // Import the component dynamically
        const module = await import("./settings/SettingsModal.svelte");
        SettingsModal = module.default;
      } catch (err) {
        console.error("Error loading SettingsModal:", err);
        loadingSettingsModal = false;
        return; // Don't proceed if loading failed
      } finally {
        loadingSettingsModal = false; // Ensure this is always reset
      }
    }

    await tick();

    // Open the settings modal
    soundService.open();
    modalService.openModal("settings_modal");
  }

  function closeSettingsModal() {
    soundService.close();
    modalService.closeModal();
  }

  let contributorReason = "";

  function loadContributorModal() {
    if (ContributorModal) return Promise.resolve(ContributorModal);
    if (!contributorModalPromise) {
      contributorModalPromise = import("./modals/ContributorModal.svelte")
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

  async function openContributorModal(event) {
    contributorReason = event?.detail?.reason || "";
    if (openingContributorModal) {
      return;
    }

    openingContributorModal = true;
    try {
      if (
        modalService.isModalOpen() &&
        modalService.activeModal?.id !== "contributor_modal"
      ) {
        modalService.closeModal();
        await new Promise((resolve) => setTimeout(resolve, 170));
      }
      await loadContributorModal();
    } catch (err) {
      console.error("Error loading ContributorModal:", err);
      if (browser && navigator.onLine !== false) {
        window.location.assign("/passport");
      } else if (browser) {
        window.dispatchEvent(
          new CustomEvent("ziplist:toast", {
            detail: {
              message: "Offline — reconnect to open Passport.",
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
    if (browser && !document.getElementById("contributor_modal")) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }

    window.dispatchEvent(new CustomEvent("ziplist-contributor-modal-opened"));
    soundService.open();
    modalService.openModal("contributor_modal");
  }

  function closeContributorModal() {
    soundService.close();
    modalService.closeModal();
  }

  async function openShareModal(event) {
    shareModalProps = { ...(event?.detail || {}) };
    shareModalMountKey += 1;

    if (
      modalService.isModalOpen() &&
      modalService.activeModal?.id !== "share_live_modal"
    ) {
      modalService.closeModal();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    if (loadingShareModal) return;

    if (!ShareLiveModal) {
      loadingShareModal = true;
      try {
        const module = await import("./modals/ShareLiveModal.svelte");
        ShareLiveModal = module.default;
      } catch (err) {
        console.error("Error loading ShareLiveModal:", err);
        loadingShareModal = false;
        return;
      } finally {
        loadingShareModal = false;
      }
    }

    await tick();
    soundService.open();
    modalService.openModal("share_live_modal");
  }

  function closeShareModal() {
    soundService.close();
    modalService.closeModal();
  }

  async function openPasteModal(event) {
    pasteModalProps = { ...(event?.detail || {}) };

    if (
      modalService.isModalOpen() &&
      modalService.activeModal?.id !== "paste_list_modal"
    ) {
      modalService.closeModal();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    if (loadingPasteModal) return;

    if (!PasteListModal) {
      loadingPasteModal = true;
      try {
        const module = await import("./modals/PasteListModal.svelte");
        PasteListModal = module.default;
      } catch (err) {
        console.error("Error loading PasteListModal:", err);
        loadingPasteModal = false;
        return;
      } finally {
        loadingPasteModal = false;
      }
    }

    await tick();
    soundService.open();
    modalService.openModal("paste_list_modal");
    pasteModalInstance?.focusTextarea?.();
  }

  function closePasteModal() {
    soundService.close();
    modalService.closeModal();
  }

  function closeModal() {
    soundService.close();
    modalService.closeModal();
  }

  // Function to preload speech model for faster initial response
  function preloadSpeechModel() {
    if (!speechModelPreloaded && browser) {
      speechModelPreloaded = true;

      geminiService.preloadModel().catch((err) => {
        // Just log the error, don't block UI
        console.error("Error preloading speech model:", err);
        // Reset so we can try again
        speechModelPreloaded = false;
      });
    }
  }

  function handleStorageError(event) {
    uiActions.setErrorMessage(event.detail.message);
  }

  function hasLaunchRecordIntent() {
    if (!browser) return false;
    return (
      new URLSearchParams(window.location.search).get("action") ===
      LAUNCH_RECORD_ACTION
    );
  }

  function prepareRecorderOnLaunch() {
    preloadSpeechModel();

    autoRecordTimeout = window.setTimeout(() => {
      const recordButton = document.querySelector("[data-record-button]");

      recordButton?.scrollIntoView({ behavior: "smooth", block: "center" });
      recordButton?.focus({ preventScroll: true });
      uiActions.setScreenReaderMessage(
        "Recorder ready. Tap the record button to allow microphone access.",
      );

      autoRecordTimeout = null;
    }, 500);
  }

  function clearPostTranscriptionScroll() {
    if (postTranscriptionScrollTimeout) {
      clearTimeout(postTranscriptionScrollTimeout);
      postTranscriptionScrollTimeout = null;
    }
  }

  function schedulePostTranscriptionScroll() {
    clearPostTranscriptionScroll();
    postTranscriptionScrollTimeout = setTimeout(() => {
      scrollToLists();
      postTranscriptionScrollTimeout = null;
    }, 100);
  }

  function closePermissionError() {
    soundService.close();
    uiActions.setPermissionError(false);
    uiActions.clearErrorMessage();

    if (get(audioState).state === AudioStates.PERMISSION_DENIED) {
      audioActions.updateState(AudioStates.IDLE);
    }
  }

  function handleToggleRecording() {
    void audioRecorderService.toggleRecording();
  }

  function discardActiveRecording() {
    audioRecorderService.discardActiveRecording();
  }

  function handleHoldStart() {
    audioRecorderService.handleHoldStart();
  }

  function handleHoldEnd() {
    audioRecorderService.handleHoldEnd();
  }

  function retryLastTranscription() {
    void audioRecorderService.retryLastTranscription();
  }

  function dismissRetry() {
    audioRecorderService.dismissRetry();
  }

  let unwireTypewriter = null;

  onDestroy(() => {
    if (typeof unwireTypewriter === "function") {
      unwireTypewriter();
    }
    if (typeof preloadCleanup === "function") {
      preloadCleanup();
    }

    if (settingsModalPreloadTimeout) {
      clearTimeout(settingsModalPreloadTimeout);
      settingsModalPreloadTimeout = null;
    }

    if (autoRecordTimeout) {
      clearTimeout(autoRecordTimeout);
      autoRecordTimeout = null;
    }

    clearPostTranscriptionScroll();
    audioRecorderService.setHooks({ onItemsLanded: null });
    audioRecorderService.teardown();
    firstVisitService.cancelPendingIntroModal();
    modalService.cleanup();
    pwaService.cleanup();

    if (browser) {
      window.removeEventListener("ziplist-storage-error", handleStorageError);
      window.removeEventListener(
        "ziplist-open-contributor",
        openContributorModal,
      );
      window.removeEventListener("ziplist-open-share", openShareModal);
      window.removeEventListener("ziplist-open-paste", openPasteModal);
    }
  });

  $: recordButtonDisabled =
    !$isRecording &&
    ($recorderUiState.isStartingRecording ||
      $isTranscribing ||
      !audioRecorderService.isStartableAudioState($audioState.state));

  // Scroll to lists container
  function scrollToLists() {
    if (browser) {
      const listsContainer = document.getElementById("lists-container");
      if (listsContainer) {
        listsContainer.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
  }

  // Lifecycle hooks
  onMount(() => {
    // Initialize lists store from localStorage
    listsStore.initialize();
    audioRecorderService.setHooks({
      onItemsLanded: schedulePostTranscriptionScroll,
    });

    if (browser) {
      const preloadOnInteraction = () => {
        soundService.warmContext();
        preloadSpeechModel();
        window.removeEventListener("pointerdown", preloadOnInteraction);
        window.removeEventListener("keydown", preloadOnInteraction);
      };

      window.addEventListener("pointerdown", preloadOnInteraction, {
        once: true,
      });
      window.addEventListener("keydown", preloadOnInteraction, { once: true });

      const preloadTimeout = window.setTimeout(preloadSpeechModel, 1500);

      preloadCleanup = () => {
        window.clearTimeout(preloadTimeout);
        window.removeEventListener("pointerdown", preloadOnInteraction);
        window.removeEventListener("keydown", preloadOnInteraction);
      };
    }

    // Pre-load lightweight Settings & Passport modals after initial paint so
    // tapping Options or Passport opens on the very next frame (DiceBear stays
    // lazy inside MembershipCard and never blocks modal open).
    settingsModalPreloadTimeout = window.setTimeout(async () => {
      if (!SettingsModal && !loadingSettingsModal) {
        try {
          loadingSettingsModal = true;
          const module = await import("./settings/SettingsModal.svelte");
          SettingsModal = module.default;
          loadingSettingsModal = false;
        } catch (err) {
          console.error("Error pre-loading SettingsModal:", err);
          loadingSettingsModal = false;
        }
      }
      void loadContributorModal().catch((err) => {
        console.warn("Error pre-loading ContributorModal:", err);
      });
      settingsModalPreloadTimeout = null;
    }, 1000);

    // Mobile PWAs cannot reliably open the microphone on launch without a fresh
    // tap. Treat a launch intent as "ready the recorder" instead of forcing a
    // permission prompt.
    //
    // The old STORAGE_KEYS.AUTO_RECORD check that also sat here is gone. The
    // "Ready Mic" toggle that set it was removed on 2026-07-31, so the read
    // could only ever return false — a condition that looked live and wasn't.
    // (It was removed on the belief that nothing read the flag; this line is
    // the proof that was wrong. The removal still stands as a product call,
    // but the dead read should not linger pretending to be a feature.)
    // Launching with ?action= still readies the recorder, which is the path
    // that actually gets used.
    if (browser && hasLaunchRecordIntent()) {
      prepareRecorderOnLaunch();
    }

    // Listen for app events (cold-boot URL pairing lives once in +layout.svelte)
    if (browser) {
      window.addEventListener("ziplist-storage-error", handleStorageError);
      window.addEventListener("ziplist-open-contributor", openContributorModal);
      window.addEventListener("ziplist-open-share", openShareModal);
      window.addEventListener("ziplist-open-paste", openPasteModal);
      // Every text field clicks like a real keyboard (Cherry MX pack,
      // lazy-fetched on first keystroke, honors the sound toggle).
      unwireTypewriter = wireTypewriterGlobally();
      pwaService.setupEventListeners();
      void pwaService.checkIfRunningAsPwa();
    }

    // Auto-open the intro on first visit. The historic root-scrollbar jump
    // (showModal() hiding the scrollbar mid-open) is now neutralised: app.css
    // pins `html { overflow-y: scroll }` so the gutter is always reserved, and
    // `html.modal-active { width: 100vw; padding-right: 0 }` holds width steady
    // while the modalService body-locks. showIntroModal() no-ops for returning
    // visitors and routes through modalService (so the skeleton open/close
    // animations apply).
    void firstVisitService.showIntroModal("intro_modal", 500);
  });

  /* Per-route SEO, forwarded to PageLayout. Routes used to hand-roll their own
     <svelte:head> while PageLayout emitted its ENGLISH HOMEPAGE defaults over
     the top, so every landing page shipped two of every og/twitter tag and
     three canonicals. One emitter now; the route supplies the values. */
  export let seo = {};

  $: if (browser) {
    if ($listFirstMode === "true") {
      document.documentElement.setAttribute("data-list-first", "true");
    } else {
      document.documentElement.removeAttribute("data-list-first");
    }
  }
</script>

<PageLayout {...seo} listFirst={$listFirstMode === "true"}>
  {#if $listFirstMode !== "true"}
    <ContentContainer
      on:toggleRecording={handleToggleRecording}
      on:holdstart={handleHoldStart}
      on:holdend={handleHoldEnd}
    />
  {/if}

  <!-- RecordButtonWithTimer above the List with TalkType canon button-section spacing -->
  <div
    class="button-section relative flex w-full flex-col items-center justify-center pb-4 pt-2"
    class:list-first-record-button={$listFirstMode === "true"}
  >
    <div
      class="button-container mx-auto flex w-full max-w-[500px] justify-center"
    >
      <RecordButtonWithTimer
        compact={$listFirstMode === "true"}
        recording={$isRecording}
        transcribing={$isTranscribing}
        disabled={recordButtonDisabled}
        clipboardSuccess={$uiState.clipboardSuccess}
        recordingDuration={$recordingDuration}
        progress={$transcriptionProgress}
        on:click={handleToggleRecording}
        on:discard={discardActiveRecording}
        on:holdstart={handleHoldStart}
        on:holdend={handleHoldEnd}
        on:preload={preloadSpeechModel}
      />
    </div>
  </div>

  {#if $uiState.showPermissionError || $audioState.state === AudioStates.PERMISSION_DENIED}
    <div class="mb-3 px-4" transition:fade={{ duration: 180 }}>
      <PermissionError on:close={closePermissionError} />
    </div>
  {:else if $uiState.errorMessage}
    <div
      class="mx-auto mb-3 flex w-[min(100%,30rem)] items-center justify-between gap-3 rounded-2xl border-2 border-[#1e1714] bg-[#fbf1e4] px-4 py-3 text-sm font-bold text-[#1e1714] shadow-[2px_2px_0px_#1e1714]"
      role="alert"
      transition:fade={{ duration: 180 }}
    >
      <span>{$uiState.errorMessage}</span>
      <button
        class="shrink-0 rounded-xl border-2 border-[#1e1714] bg-[#fffef7] px-3 py-1.5 text-xs font-black uppercase tracking-normal text-[#1e1714] shadow-[1px_1px_0px_#1e1714] active:translate-y-0.5 active:shadow-none"
        type="button"
        on:click={uiActions.clearErrorMessage}
      >
        Dismiss
      </button>
    </div>
  {/if}

  <!-- Nothing landed from that take: offer the same audio a second run
       before asking anyone to say it all again. -->
  {#if $recorderUiState.hasRetryBlob && !$isTranscribing}
    <div
      class="zl-retry-card mx-auto mb-3 flex w-[min(100%,30rem)] items-center justify-between gap-3"
      role="status"
      transition:fade={{ duration: 180 }}
    >
      <span class="zl-retry-text">
        Nothing came out of that one. Another listen?
      </span>
      <span class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          class="zl-retry-button"
          disabled={$recorderUiState.isRetrying}
          on:click={retryLastTranscription}
        >
          {$recorderUiState.isRetrying ? "Listening..." : "Try again"}
        </button>
        <button
          type="button"
          class="zl-retry-dismiss"
          on:click={dismissRetry}
          aria-label="Dismiss"
        >
          ✕
        </button>
      </span>
    </div>
  {/if}

  <!-- Swipeable lists container -->
  <div class="mt-0 w-full max-w-full sm:mt-2" id="lists-container">
    <SwipeableLists />
  </div>

  <svelte:fragment slot="footer-buttons">
    <FooterComponent
      openingPassport={openingContributorModal}
      on:showAbout={showAboutModal}
      on:showSettings={openSettingsModal}
      on:showContributor={openContributorModal}
    />
  </svelte:fragment>
</PageLayout>

<!-- Modals -->
<AboutModal {closeModal} />
<IntroModal
  {closeModal}
  markIntroAsSeen={() => firstVisitService.markIntroAsSeen()}
  triggerMascotRecord={handleToggleRecording}
/>

<!-- Settings Modal - lazy loaded -->
{#if SettingsModal}
  <svelte:component
    this={SettingsModal}
    closeModal={closeSettingsModal}
    on:close={closeSettingsModal}
  />
{/if}

{#if ContributorModal}
  <svelte:component
    this={ContributorModal}
    reason={contributorReason}
    closeModal={closeContributorModal}
    on:close={closeContributorModal}
  />
{/if}

{#if ShareLiveModal}
  {#key shareModalMountKey}
    <svelte:component
      this={ShareLiveModal}
      closeModal={closeShareModal}
      on:close={closeShareModal}
      {...shareModalProps}
    />
  {/key}
{/if}

{#if PasteListModal}
  <svelte:component
    this={PasteListModal}
    bind:this={pasteModalInstance}
    closeModal={closePasteModal}
    on:close={closePasteModal}
    {...pasteModalProps}
  />
{/if}

<style>
  /* Space held for the list that is about to arrive — see the boot script in
     app.html. Only for visitors who already have a list; a min-height never
     clips, so the real card simply fills it. */
  :global(html[data-booting-lists="true"]) #lists-container {
    min-height: 22rem;
  }

  /* Retry card wears the list-row anatomy (cream surface, quiet border,
     16px corners) — it sits in the list column, so it belongs to that
     family rather than the amber alert language. */
  .zl-retry-card {
    background: var(--zl-item-bg, #fbf1e4);
    border: var(--zl-item-border-width, 2px) solid
      var(--zl-item-border-color, rgba(30, 23, 20, 0.12));
    border-radius: 16px;
    padding: 0.75rem 0.85rem;
  }

  .zl-retry-text {
    color: var(--zl-text-color-primary, #1e1714);
    font-size: 0.86rem;
    font-weight: 700;
    line-height: 1.3;
  }

  .zl-retry-button {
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

  .zl-retry-button:active:not(:disabled) {
    transform: scale(0.94);
  }

  .zl-retry-button:disabled {
    cursor: default;
    opacity: 0.6;
  }

  .zl-retry-dismiss {
    background: transparent;
    border: 0;
    border-radius: 50%;
    color: var(--zl-text-color-secondary, #3a2f2a);
    cursor: pointer;
    font-size: 0.8rem;
    min-height: 44px;
    min-width: 32px;
    opacity: 0.6;
  }

  .zl-retry-dismiss:hover {
    opacity: 1;
  }

  /* List-first: the voice button tucks into the bottom-right corner as a
     round glyph. It used to be a 380px pill pinned across the middle,
     which sat on top of the list items you were trying to read. Corner +
     round means it never covers the content column. */
  .list-first-record-button {
    position: fixed;
    /* Sits ON the measured footer height, not a guess at it. The old
       4.25rem was 68px against an 85px desktop footer, so the button
       overlapped the bar by 17px and its shadow bled across the border.
       The fallback only matters for the frame before the observer reports,
       and is deliberately generous. */
    bottom: calc(var(--zl-footer-height, 5.5rem) + 0.85rem);
    right: max(env(safe-area-inset-right), 1rem);
    left: auto;
    z-index: 40;
    margin: 0;
    width: auto;
    display: block;
    filter: drop-shadow(0 10px 22px rgba(0, 0, 0, 0.18));
  }

  :global(html[data-has-items="true"])
    .button-section:not(.list-first-record-button) {
    padding-top: 0.25rem;
    padding-bottom: 0.75rem;
  }

  /* The picker dots stay centred in the flow now — with the button out of
     the middle there's nothing for them to collide with. */
  :global(.list-first-shell .pagination-dots) {
    margin-top: 0.5rem;
  }
</style>
