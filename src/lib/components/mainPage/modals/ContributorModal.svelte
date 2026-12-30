<script>
  import { onMount, tick } from "svelte";
  import { browser } from "$app/environment";
  import {
    getContributorTokenSnapshot,
    isContributor,
    readContributorStamps,
    readContributorTerm,
    setContributorStatus,
  } from "$lib";
  import {
    CONTRIBUTOR_BENEFITS,
    CONTRIBUTOR_COPY,
    CONTRIBUTOR_REASONS,
  } from "$lib/config/pricing.js";
  import { ANIMATION } from "$lib/constants.js";
  import ModalCloseButton from "./ModalCloseButton.svelte";
  import { Mascot } from "$lib/components/ui";
  import { soundService } from "$lib/services/infrastructure/soundService";
  import { hapticService } from "$lib/services/infrastructure";
  import MembershipCard from "$lib/components/ui/MembershipCard.svelte";
  import PassportIdentityChip from "$lib/components/ui/PassportIdentityChip.svelte";
  import SyncPresence from "$lib/components/ui/SyncPresence.svelte";
  import Confetti from "$lib/components/ui/Confetti.svelte";
  import {
    generateMemberIdentity,
    parseFourWordPasskey,
  } from "$lib/softstack-passport/identity.js";
  import {
    readStoredSupporterCode,
    saveStoredSupporterCode,
    getVaultHash,
  } from "$lib/services/vaultHashStorage.js";
  import { extractPairingInput } from "$lib/services/realtime/qrHandshakeService.js";
  import { deviceSyncStore } from "$lib/services/realtime/deviceSyncStore.js";
  import { hydrateContributorPassport } from "$lib/services/contributorPass.js";
  import {
    applyPasskeyInputEvent,
    toEmailAvatarDataUri,
  } from "$lib/services/realtime/passkeyInput.js";
  import {
    formatPassportSyncStatus,
    formatPassportTermLabel,
  } from "$lib/utils/passportUi.js";
  import { modalService } from "$lib/services/modals";

  export let closeModal = () => {};
  export let reason = "";

  $: reasonNote = CONTRIBUTOR_REASONS[reason] || "";

  const MAX_PASSPORT_CODE_LENGTH = 160;
  const AVATAR_KEY = "ziplist_passport_custom_avatar_v1";

  let code = "";
  let errorMessage = "";
  let isSubmitting = false;
  let isStartingCheckout = false;
  let view = "pitch"; // 'pitch' or 'redeem'
  let codeInput;
  let showConfetti = false;
  let passportCode = "";
  let vaultHash = "";
  let showEmailForm = false;
  let emailInput = "";
  let emailError = "";
  let isSendingEmail = false;
  let emailSent = false;
  let emailInputEl;

  let showWordsForm = false;
  let wordsInput = "";
  let wordsError = "";
  let wordsBusy = false;
  let wordsInputEl;
  let showUnifyForm = false;
  let unifyInput = "";
  let unifyError = "";
  let unifyBusy = false;
  let unifyInputEl;
  let showStampExisting = false;
  let stampPhraseInput = "";
  let stampPhraseInputEl;
  let showRedeemTarget = false;
  let redeemTargetInput = "";
  let justSynced = false;
  let confirmingDisconnect = false;
  let isHydratingPassport = false;
  let hydrationStatus = "idle";
  let stampsFetchSeq = 0;

  let passportExpiry = null;
  let passportIsLifetime = false;
  let passportStamps = [];

  $: passportDaysLeft = passportExpiry
    ? Math.ceil((passportExpiry.getTime() - Date.now()) / 86400000)
    : null;
  $: mintedTermLabel = formatPassportTermLabel({
    isLifetime: passportIsLifetime,
    expiry: passportExpiry,
    daysLeft: passportDaysLeft,
  });
  $: syncPeers = Math.max(0, $deviceSyncStore.peers || 0);
  $: hasSyncFault = ["mismatch", "error", "unavailable"].includes(
    $deviceSyncStore.status,
  );
  $: mintedStatusLabel = formatPassportSyncStatus({
    status: $deviceSyncStore.status,
    peers: syncPeers,
  });

  $: if (browser && $isContributor && !passportCode) {
    passportCode = readStoredSupporterCode() || "";
  }

  $: parsedPhrase = parseFourWordPasskey(passportCode)?.phrase || "";
  $: hasPasskey = Boolean(parsedPhrase);
  $: parsedUnifyPhrase = parseFourWordPasskey(unifyInput)?.phrase || "";
  $: unifySamePassport = Boolean(
    parsedUnifyPhrase && parsedUnifyPhrase === parsedPhrase,
  );
  $: unifyIdentity =
    parsedUnifyPhrase && !unifySamePassport
      ? generateMemberIdentity("", "", { phrase: parsedUnifyPhrase })
      : null;
  $: parsedStampPhrase = parseFourWordPasskey(stampPhraseInput)?.phrase || "";
  $: stampIdentity = parsedStampPhrase
    ? generateMemberIdentity("", "", { phrase: parsedStampPhrase })
    : null;
  $: parsedRedeemTarget =
    parseFourWordPasskey(redeemTargetInput)?.phrase || "";

  $: hashSeed = passportCode || ($isContributor ? "contributor-active" : "");

  $: if (hashSeed) {
    getVaultHash(hashSeed)
      .then((h) => {
        vaultHash = h;
      })
      .catch(() => {});
  } else {
    vaultHash = "";
  }

  function refreshStoredPassport() {
    if (!browser) return;
    const term = readContributorTerm();
    passportExpiry = term.expiry;
    passportIsLifetime = term.isLifetime;
    passportStamps = readContributorStamps();
    const storedCode = readStoredSupporterCode();
    passportCode = storedCode || "";
    const seed = storedCode || ($isContributor ? "contributor-active" : "");
    if (seed) {
      getVaultHash(seed)
        .then((h) => {
          vaultHash = h;
        })
        .catch(() => {});
    } else {
      vaultHash = "";
    }
  }

  async function hydrateMissingPasskey() {
    if (!browser || !$isContributor) return;
    refreshStoredPassport();
    if (parseFourWordPasskey(passportCode)?.phrase) {
      hydrationStatus = "ready";
      isHydratingPassport = false;
      return;
    }
    isHydratingPassport = true;
    hydrationStatus = "loading";
    try {
      const result = await hydrateContributorPassport();
      refreshStoredPassport();
      if (parseFourWordPasskey(passportCode)?.phrase) {
        hydrationStatus = "ready";
      } else if (result?.status === "offline") {
        hydrationStatus = "offline";
      } else {
        hydrationStatus = "invalid";
      }
    } finally {
      isHydratingPassport = false;
    }
  }

  async function syncRemoteStamps() {
    if (!browser || !$isContributor) return;
    const token = getContributorTokenSnapshot();
    if (!token) return;
    const seq = ++stampsFetchSeq;
    try {
      const res = await fetch("/api/contributor/stamps", {
        headers: { "x-ziplist-contributor-token": token },
      });
      if (!res.ok || seq !== stampsFetchSeq) return;
      const data = await res.json().catch(() => null);
      if (
        seq === stampsFetchSeq &&
        Array.isArray(data?.stamps) &&
        data.stamps.length > 0
      ) {
        passportStamps = data.stamps;
      }
    } catch {
      // Fail open to local/JWT stamps
    }
  }

  function handleModalOpened() {
    refreshStoredPassport();
    if ($isContributor) {
      if (!parseFourWordPasskey(passportCode)?.phrase) {
        void hydrateMissingPasskey();
      }
      void syncRemoteStamps();
    }
  }

  onMount(() => {
    if (!browser) return;
    refreshStoredPassport();
    if ($isContributor) {
      if (!parseFourWordPasskey(passportCode)?.phrase) {
        void hydrateMissingPasskey();
      }
      void syncRemoteStamps();
    }
    window.addEventListener("ziplist-passport-changed", refreshStoredPassport);
    window.addEventListener(
      "ziplist-contributor-modal-opened",
      handleModalOpened,
    );
    return () => {
      window.removeEventListener(
        "ziplist-passport-changed",
        refreshStoredPassport,
      );
      window.removeEventListener(
        "ziplist-contributor-modal-opened",
        handleModalOpened,
      );
    };
  });

  function claimStorageKey(checkoutId) {
    return `ziplist_checkout_claim_${checkoutId}`;
  }

  function setCheckoutClaim(checkoutId, claimToken) {
    if (!browser || !checkoutId || !claimToken) return false;
    try {
      sessionStorage.setItem(claimStorageKey(checkoutId), claimToken);
      return true;
    } catch (error) {
      console.warn("Failed to store checkout claim:", error);
      return false;
    }
  }

  async function showRedeem() {
    errorMessage = "";
    view = "redeem";
    await tick();
    codeInput?.focus();
    modalService.scrollFocusedInputIntoView(codeInput);
  }

  function handleCodeInput(event) {
    code = applyPasskeyInputEvent(event);
  }

  function handleWordsInput(event) {
    wordsInput = applyPasskeyInputEvent(event);
  }

  function handleUnifyInput(event) {
    unifyInput = applyPasskeyInputEvent(event);
    unifyError = "";
  }

  function handleStampPhraseInput(event) {
    stampPhraseInput = applyPasskeyInputEvent(event);
    errorMessage = "";
  }

  function handleRedeemTargetInput(event) {
    redeemTargetInput = applyPasskeyInputEvent(event);
    errorMessage = "";
  }

  function handleClose() {
    closeModal();
  }

  function handleDialogClose() {
    setTimeout(() => {
      view = "pitch";
      errorMessage = "";
      showConfetti = false;
      showEmailForm = false;
      emailInput = "";
      emailError = "";
      emailSent = false;
      showWordsForm = false;
      wordsInput = "";
      wordsError = "";
      showUnifyForm = false;
      unifyInput = "";
      unifyError = "";
      showStampExisting = false;
      stampPhraseInput = "";
      showRedeemTarget = false;
      redeemTargetInput = "";
      justSynced = false;
      confirmingDisconnect = false;
    }, ANIMATION.MODAL.CLOSE_DURATION);
  }

  async function toggleEmailForm() {
    emailError = "";
    emailSent = false;
    showEmailForm = !showEmailForm;
    if (showEmailForm) {
      showWordsForm = false;
      showUnifyForm = false;
      await tick();
      emailInputEl?.focus();
      modalService.scrollFocusedInputIntoView(emailInputEl);
    }
  }

  async function toggleWordsForm() {
    wordsError = "";
    showWordsForm = !showWordsForm;
    if (showWordsForm) {
      showEmailForm = false;
      showUnifyForm = false;
      await tick();
      wordsInputEl?.focus();
      modalService.scrollFocusedInputIntoView(wordsInputEl);
    }
  }

  async function toggleUnifyForm() {
    unifyError = "";
    showUnifyForm = !showUnifyForm;
    if (showUnifyForm) {
      showEmailForm = false;
      showWordsForm = false;
      await tick();
      unifyInputEl?.focus();
      modalService.scrollFocusedInputIntoView(unifyInputEl);
    }
  }

  async function toggleStampExisting() {
    errorMessage = "";
    showStampExisting = !showStampExisting;
    if (!showStampExisting) {
      stampPhraseInput = "";
      return;
    }
    await tick();
    stampPhraseInputEl?.focus();
    modalService.scrollFocusedInputIntoView(stampPhraseInputEl);
  }

  function toggleRedeemTarget() {
    errorMessage = "";
    showRedeemTarget = !showRedeemTarget;
    if (!showRedeemTarget) {
      redeemTargetInput = "";
    }
  }

  async function handleUnifyPassport() {
    if (!browser || unifyBusy) return;
    if (!parsedUnifyPhrase) {
      unifyError = "Enter all 4 words from the other Passport.";
      return;
    }
    if (unifySamePassport) {
      unifyError = "ZipList is already on this Passport.";
      return;
    }

    const token = getContributorTokenSnapshot();
    if (!token) {
      unifyError = "Re-link this Passport first, then unify.";
      return;
    }

    unifyBusy = true;
    unifyError = "";
    try {
      const response = await fetch("/api/contributor/rekey", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-ziplist-contributor-token": token,
        },
        body: JSON.stringify({ targetPhrase: parsedUnifyPhrase }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.valid || !payload.phrase) {
        unifyError =
          payload.error || "Could not unify right now. Try once more.";
        return;
      }

      const personalCode = saveStoredSupporterCode(payload.phrase);
      setContributorStatus(true, payload.token || token);
      passportCode = personalCode;
      const term = readContributorTerm(payload.token || undefined);
      passportExpiry = term.expiry;
      passportIsLifetime = term.isLifetime;
      passportStamps =
        Array.isArray(payload.visaStamps) && payload.visaStamps.length > 0
          ? payload.visaStamps
          : readContributorStamps(payload.token || undefined);
      vaultHash = await getVaultHash(personalCode);
      await deviceSyncStore.enableSync();

      unifyInput = "";
      showUnifyForm = false;
      justSynced = true;
      showConfetti = true;
      soundService?.fanfare?.({ force: true });
      hapticService?.notification?.("success");
      window.dispatchEvent(
        new CustomEvent("ziplist:toast", {
          detail: {
            message: "Passports unified — lists syncing under one key",
            type: "success",
          },
        }),
      );
    } catch (error) {
      console.error("Failed to unify Passport:", error);
      unifyError = "Unify paused — check connection and try once more.";
    } finally {
      unifyBusy = false;
    }
  }

  async function redeemAndLink(rawInput, targetPhrase = "") {
    const extracted = extractPairingInput(rawInput);
    const candidateCode = extracted?.code || rawInput.trim();
    const candidateSyncPhrase = extracted?.phrase || "";

    if (!candidateCode) {
      return { ok: false, error: "Enter a 4-word passkey to unlock." };
    }

    const response = await fetch("/api/contributor/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        code: candidateCode,
        ...(targetPhrase ? { targetPhrase } : {}),
      }),
    });
    const payload = await response.json().catch(() => ({}));

    if (!response.ok || !payload.valid) {
      return {
        ok: false,
        error: payload.error || "Check the 4-word passkey and try once more.",
      };
    }

    const personalCode = saveStoredSupporterCode(
      payload.phrase || payload.code || candidateCode,
    );
    setContributorStatus(true, payload.token || null);
    deviceSyncStore.pairWithPhrase(candidateSyncPhrase || "");
    passportCode = personalCode;
    const term = readContributorTerm(payload.token || undefined);
    passportExpiry = term.expiry;
    passportIsLifetime = term.isLifetime;
    passportStamps =
      Array.isArray(payload.visaStamps) && payload.visaStamps.length > 0
        ? payload.visaStamps
        : readContributorStamps(payload.token || undefined);
    vaultHash = await getVaultHash(personalCode);
    await deviceSyncStore.enableSync();

    return { ok: true };
  }

  async function handleWordsRestore() {
    if (!browser || wordsBusy) return;
    const raw = wordsInput.trim();
    if (!raw) return;

    wordsBusy = true;
    wordsError = "";

    try {
      const result = await redeemAndLink(raw);
      if (!result.ok) {
        wordsError = result.error;
        return;
      }

      wordsInput = "";
      showWordsForm = false;
      justSynced = true;
      showConfetti = true;
      soundService?.fanfare?.({ force: true });
      hapticService?.notification?.("success");
      window.dispatchEvent(
        new CustomEvent("ziplist:toast", {
          detail: {
            message: "Devices linked",
            type: "success",
          },
        }),
      );
    } catch (error) {
      console.error("Failed to link 4-word passkey:", error);
      wordsError = "Passkey check needs one more try in a moment.";
    } finally {
      wordsBusy = false;
    }
  }

  function handleDisconnectPassport() {
    if (!browser) return;
    deviceSyncStore.disableSync();
    setContributorStatus(false, null);
    passportCode = "";
    vaultHash = "";
    passportExpiry = null;
    passportIsLifetime = false;
    passportStamps = [];
    confirmingDisconnect = false;
    justSynced = false;
    soundService?.select?.();
  }

  async function handleEmailPassport() {
    if (!browser || isSendingEmail) return;
    const targetEmail = emailInput.trim();
    const targetCode = passportCode || code || readStoredSupporterCode();
    if (!targetEmail || !targetCode) return;

    isSendingEmail = true;
    emailError = "";

    try {
      const contributorToken = getContributorTokenSnapshot();
      const { readCustomPassportAvatar } =
        await import("$lib/softstack-passport/avatar.js");
      const customAvatar = readCustomPassportAvatar(undefined, AVATAR_KEY);
      const avatarDataUri = customAvatar
        ? await toEmailAvatarDataUri(customAvatar)
        : "";

      const headers = { "Content-Type": "application/json" };
      if (contributorToken) {
        headers["x-ziplist-contributor-token"] = contributorToken;
      }

      const response = await fetch("/api/contributor/email-pass", {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: targetEmail,
          code: targetCode,
          phrase: parseFourWordPasskey(targetCode)?.phrase || "",
          ...(avatarDataUri ? { avatarDataUri } : {}),
        }),
      });
      const payload = await response.json().catch(() => ({}));

      if (!response.ok || !payload.sent) {
        emailError =
          payload.error ||
          "Email delivery paused right now. Try once more in a moment.";
        return;
      }

      emailInput = "";
      showEmailForm = false;
      emailSent = true;
      soundService?.copySuccess?.({ force: true });
      hapticService?.impact?.("light");
      window.dispatchEvent(
        new CustomEvent("ziplist:toast", {
          detail: {
            type: "success",
            message: "Passport dispatched to inbox",
          },
        }),
      );
    } catch (error) {
      console.warn("Failed to email contributor passport:", error);
      emailError =
        "Email delivery paused right now. Try once more in a moment.";
    } finally {
      isSendingEmail = false;
    }
  }

  async function handleCheckout() {
    if (!browser || isStartingCheckout || $isContributor) return;

    if (showStampExisting && stampPhraseInput.trim() && !parsedStampPhrase) {
      errorMessage =
        "Finish all 4 words from the existing Passport, or clear to mint a fresh one.";
      return;
    }

    isStartingCheckout = true;
    errorMessage = "";

    try {
      const response = await fetch("/api/contributor/checkout", {
        method: "POST",
        ...(parsedStampPhrase
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ targetPhrase: parsedStampPhrase }),
            }
          : {}),
      });
      const payload = await response.json().catch(() => ({}));

      if (!response.ok || !payload.checkoutUrl) {
        errorMessage = payload.error || CONTRIBUTOR_COPY.checkoutError;
        return;
      }

      if (!setCheckoutClaim(payload.checkoutId, payload.claimToken)) {
        errorMessage =
          "Browser storage is blocked (private mode?). Checkout needs storage to deliver the Passport key.";
        return;
      }
      window.location.assign(payload.checkoutUrl);
    } catch (error) {
      console.error("Failed to start contributor checkout:", error);
      errorMessage = "Checkout needs one more try in a moment.";
    } finally {
      isStartingCheckout = false;
    }
  }

  async function handleUnlock() {
    if (!browser || isSubmitting) return;

    if (showRedeemTarget && redeemTargetInput.trim() && !parsedRedeemTarget) {
      errorMessage =
        "Finish all 4 words from the existing Passport, or clear the field.";
      return;
    }

    isSubmitting = true;
    errorMessage = "";

    try {
      const result = await redeemAndLink(code, parsedRedeemTarget);
      if (!result.ok) {
        errorMessage = result.error;
        return;
      }

      showConfetti = true;
      soundService?.fanfare?.({ force: true });
      hapticService?.notification?.("success");
      view = "pitch";
      code = "";
      redeemTargetInput = "";
      showRedeemTarget = false;

      window.dispatchEvent(
        new CustomEvent("ziplist:toast", {
          detail: {
            message: "ZipList Passport unlocked",
            type: "success",
          },
        }),
      );
    } catch (error) {
      console.error("Failed to redeem code:", error);
      errorMessage = "Redeem needs one more try in a moment.";
    } finally {
      isSubmitting = false;
    }
  }
</script>

<dialog
  id="contributor_modal"
  class="modal"
  aria-labelledby="contributor_modal_title"
  aria-describedby="contributor_modal_description"
  aria-modal="true"
  on:close={handleDialogClose}
>
  <div
    class="zl-modal-md zl-modal-contained modal-box relative"
    class:zl-passport-redeem={view === "redeem"}
  >
    <form method="dialog">
      <ModalCloseButton
        closeModal={handleClose}
        label="Close Passport modal"
        modalId="contributor_modal"
      />
    </form>

    <div
      class="zl-modal-scroll-area zl-passport-scroll min-h-0 space-y-3 overflow-y-auto overflow-x-hidden pb-1 pr-1 sm:space-y-3.5"
    >
      <div
        class="justify-center pt-0.5 {view === 'redeem'
          ? 'hidden sm:flex'
          : 'flex'}"
      >
        <div
          class="animate-zl-pulse-slow zl-pitch-hero h-14 w-14 sm:h-16 sm:w-16"
        >
          <Mascot interactive={false} aura={false} float={false} />
        </div>
      </div>

      {#if $isContributor && view !== "redeem"}
        <!-- 1. Unlocked Passport Holder State -->
        <div class="space-y-1 text-center">
          <h3
            id="contributor_modal_title"
            class="whitespace-nowrap px-1 text-[clamp(1.15rem,5vw,1.55rem)] font-black leading-[1.15] tracking-tight text-[#1e1714] sm:text-2xl"
          >
            {#if justSynced}
              🎉 Devices <span class="zl-marker">Linked!</span>
            {:else if hasPasskey || isHydratingPassport}
              Passport <span class="zl-marker">Ready</span>
            {:else}
              Link <span class="zl-marker">Passport</span>
            {/if}
          </h3>
          <p
            id="contributor_modal_description"
            class="px-2 text-xs font-bold leading-snug text-[#5c514a] sm:text-sm"
          >
            {#if justSynced}
              Lists stay in sync across screens.
            {:else if hasPasskey}
              Tap passkey to copy · flip for QR
            {:else if isHydratingPassport}
              Loading Passport card…
            {:else if hydrationStatus === "offline"}
              Reconnect once to load this Passport card, or enter a 4-word
              passkey below.
            {:else}
              Enter a 4-word passkey below to finish linking this Passport.
            {/if}
          </p>
        </div>

        {#if hasPasskey}
          <div class="flex flex-col items-center gap-1.5 py-1">
            <MembershipCard
              {vaultHash}
              {passportCode}
              passportPhrase={parsedPhrase}
              termLabel={mintedTermLabel}
              statusLabel={mintedStatusLabel}
              stamps={passportStamps}
            />
          </div>
        {:else if isHydratingPassport}
          <div class="flex justify-center py-1">
            <div
              class="flex aspect-[1.586/1] w-full max-w-[340px] items-center justify-center rounded-2xl border-2 border-[#1e1714]/20 bg-[#fbf1e4] px-4 text-xs font-extrabold text-[#5c514a]"
              aria-busy="true"
            >
              Syncing 4-word passkey…
            </div>
          </div>
        {/if}

        {#if hasSyncFault}
          <SyncPresence />
        {/if}

        <div class="space-y-2.5 pt-1 text-center">
          {#if hasPasskey}
            <button
              type="button"
              class="zl-passport-gold-btn"
              class:is-sent={emailSent}
              on:click={toggleEmailForm}
              aria-expanded={showEmailForm}
            >
              {emailSent ? "Passport emailed" : "Email Passport"}
            </button>

            {#if showEmailForm}
              <form
                class="mx-auto flex max-w-sm flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 shadow-[3px_3px_0px_#1e1714]"
                on:submit|preventDefault={handleEmailPassport}
              >
                <label
                  for="passport-email-input"
                  class="text-left text-xs font-black text-[#1e1714]"
                >
                  Send Passport &amp; 4-word passkey by email
                </label>
                <div class="flex gap-1.5">
                  <input
                    id="passport-email-input"
                    bind:this={emailInputEl}
                    bind:value={emailInput}
                    type="email"
                    required
                    placeholder="hello@domain.com"
                    autocomplete="email"
                    class="min-h-11 min-w-0 flex-1 rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 text-base font-bold text-[#1e1714] focus:border-[#1e1714] focus:outline-none focus:ring-0 sm:text-sm"
                  />
                  <button
                    type="submit"
                    disabled={isSendingEmail || !emailInput.trim()}
                    class="min-h-11 rounded-xl border-2 border-[#1e1714] bg-[#ffbe0b] px-3.5 py-2 text-xs font-black text-[#1e1714] shadow-[2px_2px_0px_#1e1714] transition hover:bg-[#ffd04a] active:bg-[#f2ac00] disabled:opacity-50"
                  >
                    {isSendingEmail ? "Sending..." : "Send"}
                  </button>
                </div>
                {#if emailError}
                  <p
                    class="text-left text-xs font-bold text-[#8f3a28]"
                    aria-live="polite"
                  >
                    {emailError}
                  </p>
                {/if}
              </form>
            {/if}

            <div class="grid grid-cols-2 gap-2">
              <button
                type="button"
                class="flex min-h-[3.1rem] w-full flex-col items-center justify-center rounded-xl border-[1.5px] px-2.5 py-2 text-center text-[#1e1714] transition-colors hover:border-[#1e1714]/45 hover:bg-[#efe5d2] active:scale-[0.98] {showWordsForm
                  ? 'border-[#1e1714]/50 bg-[#efe5d2]'
                  : 'border-[#1e1714]/25 bg-[#f6efe2]'}"
                aria-expanded={showWordsForm}
                on:click={toggleWordsForm}
              >
                <span class="text-xs font-black leading-tight sm:text-sm"
                  >Switch key</span
                >
                <span
                  class="mt-0.5 text-[10.5px] font-bold leading-tight text-[#5c514a]"
                  >Load another card</span
                >
              </button>
              <button
                type="button"
                class="flex min-h-[3.1rem] w-full flex-col items-center justify-center rounded-xl border-[1.5px] px-2.5 py-2 text-center text-[#1e1714] transition-colors hover:border-[#1e1714]/45 hover:bg-[#efe5d2] active:scale-[0.98] {showUnifyForm
                  ? 'border-[#1e1714]/50 bg-[#efe5d2]'
                  : 'border-[#1e1714]/25 bg-[#f6efe2]'}"
                aria-expanded={showUnifyForm}
                on:click={toggleUnifyForm}
              >
                <span class="text-xs font-black leading-tight sm:text-sm"
                  >Unify apps</span
                >
                <span
                  class="mt-0.5 text-[10.5px] font-bold leading-tight text-[#5c514a]"
                  >Merge into one key</span
                >
              </button>
            </div>

            {#if showUnifyForm}
              <form
                class="mx-auto flex max-w-sm flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 text-left shadow-[3px_3px_0px_#1e1714]"
                on:submit|preventDefault={handleUnifyPassport}
              >
                <label
                  for="passport-unify-input"
                  class="text-xs font-black text-[#1e1714]"
                >
                  Move ZipList onto another app's 4-word passkey:
                </label>
                <p class="text-[11px] font-bold leading-snug text-[#5c514a]">
                  Enter the 4 words from TalkType or another SoftStack Passport.
                  Local lists stay safe and re-sync under one shared card.
                </p>
                <input
                  id="passport-unify-input"
                  bind:this={unifyInputEl}
                  value={unifyInput}
                  on:input={handleUnifyInput}
                  type="text"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  enterkeyhint="go"
                  placeholder="e.g. umbra-scanner-amplify-cosmos"
                  maxlength={MAX_PASSPORT_CODE_LENGTH}
                  class="min-h-11 w-full rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 font-mono text-base font-bold text-[#1e1714] focus:border-[#1e1714] focus:outline-none focus:ring-0 sm:text-sm"
                />
                {#if unifySamePassport}
                  <p class="text-xs font-bold text-[#5c514a]" aria-live="polite">
                    Already on this Passport.
                  </p>
                {:else if unifyIdentity}
                  <PassportIdentityChip
                    phrase={parsedUnifyPhrase}
                    caption="Moves ZipList onto this Passport"
                  />
                {:else if unifyInput.trim()}
                  <p class="text-xs font-bold text-[#5c514a]" aria-live="polite">
                    Needs all 4 words with dashes.
                  </p>
                {/if}
                <button
                  type="submit"
                  disabled={unifyBusy ||
                    !parsedUnifyPhrase ||
                    unifySamePassport}
                  class="min-h-11 w-full rounded-xl border-2 border-[#1e1714] bg-[#ff5ca8] px-3.5 py-2 text-xs font-black text-[#1e1714] shadow-[2px_2px_0px_#1e1714] transition hover:bg-[#ff459b] active:bg-[#e62e84] disabled:opacity-50"
                >
                  {unifyBusy
                    ? "Moving..."
                    : unifyIdentity
                      ? `Move ZipList to ${unifyIdentity.name}`
                      : "Unify Passport"}
                </button>
                {#if unifyError}
                  <p class="text-xs font-bold text-[#8f3a28]" aria-live="polite">
                    {unifyError}
                  </p>
                {/if}
              </form>
            {/if}

            {#if showWordsForm}
              <form
                class="mx-auto flex max-w-sm flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 shadow-[3px_3px_0px_#1e1714]"
                on:submit|preventDefault={handleWordsRestore}
              >
                <label
                  for="passport-words-input"
                  class="text-left text-xs font-black text-[#1e1714]"
                >
                  4-word passkey from another device:
                </label>
                <div class="flex gap-1.5">
                  <input
                    id="passport-words-input"
                    bind:this={wordsInputEl}
                    value={wordsInput}
                    on:input={handleWordsInput}
                    type="text"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                    placeholder="e.g. velvet-octopus-drifts-by"
                    maxlength={MAX_PASSPORT_CODE_LENGTH}
                    class="min-h-11 min-w-0 flex-1 rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 text-base font-bold text-[#1e1714] focus:border-[#1e1714] focus:outline-none focus:ring-0 sm:text-sm"
                  />
                  <button
                    type="submit"
                    disabled={wordsBusy || !wordsInput.trim()}
                    class="min-h-11 rounded-xl border-2 border-[#1e1714] bg-[#ff5ca8] px-3.5 py-2 text-xs font-black text-[#1e1714] shadow-[2px_2px_0px_#1e1714] transition hover:bg-[#ff459b] active:bg-[#e62e84] disabled:opacity-50"
                  >
                    {wordsBusy ? "Checking..." : "Link"}
                  </button>
                </div>
                {#if wordsError}
                  <p
                    class="text-left text-xs font-bold text-[#8f3a28]"
                    aria-live="polite"
                  >
                    {wordsError}
                  </p>
                {/if}
              </form>
            {/if}
          {:else if !isHydratingPassport}
            <form
              class="mx-auto flex max-w-sm flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 shadow-[3px_3px_0px_#1e1714]"
              on:submit|preventDefault={handleWordsRestore}
            >
              <label
                for="passport-words-input"
                class="text-left text-xs font-black text-[#1e1714]"
              >
                4-word passkey:
              </label>
              <div class="flex gap-1.5">
                <input
                  id="passport-words-input"
                  bind:this={wordsInputEl}
                  value={wordsInput}
                  on:input={handleWordsInput}
                  type="text"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  placeholder="e.g. velvet-octopus-drifts-by"
                  maxlength={MAX_PASSPORT_CODE_LENGTH}
                  class="min-h-11 min-w-0 flex-1 rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 text-base font-bold text-[#1e1714] focus:border-[#1e1714] focus:outline-none focus:ring-0 sm:text-sm"
                />
                <button
                  type="submit"
                  disabled={wordsBusy || !wordsInput.trim()}
                  class="min-h-11 rounded-xl border-2 border-[#1e1714] bg-[#ff5ca8] px-3.5 py-2 text-xs font-black text-[#1e1714] shadow-[2px_2px_0px_#1e1714] transition hover:bg-[#ff459b] active:bg-[#e62e84] disabled:opacity-50"
                >
                  {wordsBusy ? "Checking..." : "Link"}
                </button>
              </div>
              {#if wordsError}
                <p
                  class="text-left text-xs font-bold text-[#8f3a28]"
                  aria-live="polite"
                >
                  {wordsError}
                </p>
              {/if}
            </form>

            {#if hydrationStatus === "offline"}
              <button
                type="button"
                class="zl-passport-gold-btn"
                on:click={hydrateMissingPasskey}
              >
                Retry loading card
              </button>
            {/if}
          {/if}

          <!-- Quiet device disconnect so no browser ever stays stuck on an old pass -->
          <div class="pt-1">
            {#if confirmingDisconnect}
              <div
                class="flex flex-wrap items-center justify-between gap-2 rounded-xl border-[1.5px] border-[#1e1714]/25 bg-[#fffef7] px-3 py-2 text-xs font-bold text-[#44403c]"
              >
                <span>Disconnect this browser? Local lists stay here.</span>
                <div class="flex items-center gap-1.5">
                  <button
                    type="button"
                    class="rounded-lg border border-[#1e1714]/30 bg-[#f6efe2] px-2.5 py-1 text-xs font-extrabold text-[#1e1714] hover:bg-[#efe5d2]"
                    on:click={() => (confirmingDisconnect = false)}
                  >
                    Keep
                  </button>
                  <button
                    type="button"
                    class="rounded-lg border border-[#1e1714] bg-amber-200 px-2.5 py-1 text-xs font-black text-[#1e1714] hover:bg-amber-300"
                    on:click={handleDisconnectPassport}
                  >
                    Disconnect
                  </button>
                </div>
              </div>
            {:else}
              <button
                type="button"
                class="text-xs font-bold text-[#525252] underline decoration-[#1e1714]/25 underline-offset-2 transition hover:text-[#1e1714]"
                on:click={() => (confirmingDisconnect = true)}
              >
                Disconnect this device
              </button>
            {/if}
          </div>
        </div>
      {:else if view === "redeem"}
        <!-- 2. Redeem State -->
        <div class="space-y-1 pt-2 text-center sm:pt-0">
          <h3
            id="contributor_modal_title"
            class="whitespace-nowrap px-2 text-[clamp(1.25rem,5vw,1.6rem)] font-black leading-[1.15] tracking-tight text-[#1e1714] sm:text-2xl"
          >
            Enter <span class="zl-marker">Passport Key</span>
          </h3>
          <p
            id="contributor_modal_description"
            class="text-xs font-bold leading-snug text-[#5c514a] sm:text-sm"
          >
            Paste a 4-word passkey or sync link.
          </p>
        </div>

        <form
          class="zl-passport-code-form"
          on:submit|preventDefault={handleUnlock}
        >
          <label for="contributor-code-input" class="sr-only">
            4-word passkey
          </label>
          <input
            id="contributor-code-input"
            bind:this={codeInput}
            value={code}
            on:input={handleCodeInput}
            type="text"
            placeholder="e.g. velvet-octopus-drifts-by"
            class="zl-passport-code-input"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            maxlength={MAX_PASSPORT_CODE_LENGTH}
          />

          {#if errorMessage}
            <p
              class="rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] p-2.5 text-xs font-bold text-[#8f3a28]"
              role="alert"
            >
              {errorMessage}
            </p>
          {/if}

          <button
            type="submit"
            class="zl-pitch-cta"
            disabled={isSubmitting || !code.trim()}
          >
            {isSubmitting ? "Checking key..." : "Unlock ZipList Passport"}
          </button>

          <div class="pt-1 text-center">
            <button
              type="button"
              class="inline-flex min-h-11 items-center justify-center px-2 -my-1 text-xs font-bold text-[#5c514a] underline decoration-[#1e1714]/25 underline-offset-2 transition hover:text-[#1e1714]"
              aria-expanded={showRedeemTarget}
              on:click={toggleRedeemTarget}
            >
              {showRedeemTarget
                ? "Hide existing Passport option"
                : "Redeeming a gift word onto another app's Passport?"}
            </button>
            {#if showRedeemTarget}
              <div
                class="mt-2 flex flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 text-left shadow-[2px_2px_0px_#1e1714]"
              >
                <label
                  for="contributor-redeem-target"
                  class="text-xs font-black text-[#1e1714]"
                >
                  Existing 4-word passkey to stamp (optional):
                </label>
                <input
                  id="contributor-redeem-target"
                  value={redeemTargetInput}
                  on:input={handleRedeemTargetInput}
                  type="text"
                  placeholder="e.g. umbra-scanner-amplify-cosmos"
                  class="min-h-11 w-full rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 font-mono text-base font-bold text-[#1e1714] focus:outline-none sm:text-sm"
                  autocomplete="off"
                  autocapitalize="none"
                  spellcheck="false"
                  maxlength={MAX_PASSPORT_CODE_LENGTH}
                />
                {#if parsedRedeemTarget}
                  <PassportIdentityChip
                    phrase={parsedRedeemTarget}
                    caption="Stamps ZipList onto this Passport"
                  />
                {/if}
              </div>
            {/if}
          </div>
        </form>
      {:else}
        <!-- 3. Pitch Manifesto State -->
        <div class="space-y-1 px-8 text-center sm:px-4">
          <h3
            id="contributor_modal_title"
            class="whitespace-nowrap text-[clamp(1.3rem,5.2vw,1.6rem)] font-black leading-[1.15] tracking-tight text-[#1e1714] sm:text-2xl"
          >
            {CONTRIBUTOR_COPY.headline}
            <span class="zl-marker">{CONTRIBUTOR_COPY.headlineHighlight}</span>
          </h3>
          <p
            id="contributor_modal_description"
            class="text-xs font-bold tracking-tight text-[#5c514a] sm:text-sm"
          >
            {CONTRIBUTOR_COPY.tagline}
          </p>
          {#if reasonNote}
            <p class="pt-1.5 text-xs font-bold leading-snug text-[#525252]">
              {reasonNote}
            </p>
          {/if}
        </div>

        <div class="zl-pitch-copy">
          <ul class="zl-pitch-list">
            {#each CONTRIBUTOR_BENEFITS as benefit}
              <li>{benefit}</li>
            {/each}
          </ul>
        </div>

        <div class="flex flex-col items-center gap-1.5 px-2 py-0.5 sm:px-4">
          <div class="w-full max-w-[310px]">
            <MembershipCard isPreview={true} />
          </div>
          <p class="text-center text-[11px] font-bold text-[#525252]">
            Tap card to shuffle holo skins
          </p>
        </div>

        {#if errorMessage}
          <p
            class="rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] p-2.5 text-xs font-bold text-[#8f3a28]"
            role="alert"
          >
            {errorMessage}
          </p>
        {/if}

        <div class="space-y-2 text-center">
          <button
            type="button"
            class="inline-flex min-h-11 items-center justify-center px-2 -my-1 text-xs font-extrabold text-[#5c514a] underline decoration-[#1e1714]/30 underline-offset-2 transition hover:text-[#1e1714]"
            aria-expanded={showStampExisting}
            on:click={toggleStampExisting}
          >
            {showStampExisting
              ? "Mint a fresh Passport instead"
              : "Already have a Passport from TalkType or another app?"}
          </button>

          {#if showStampExisting}
            <div
              class="mx-auto flex max-w-sm flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 text-left shadow-[3px_3px_0px_#1e1714]"
            >
              <label
                for="pitch-stamp-existing-input"
                class="text-xs font-black text-[#1e1714]"
              >
                Stamp an existing 4-word passkey:
              </label>
              <input
                id="pitch-stamp-existing-input"
                bind:this={stampPhraseInputEl}
                value={stampPhraseInput}
                on:input={handleStampPhraseInput}
                on:keydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleCheckout();
                  }
                }}
                type="text"
                autocapitalize="off"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="go"
                placeholder="e.g. umbra-scanner-amplify-cosmos"
                maxlength={MAX_PASSPORT_CODE_LENGTH}
                class="min-h-11 w-full rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 font-mono text-base font-bold text-[#1e1714] focus:border-[#1e1714] focus:outline-none sm:text-sm"
              />
              {#if parsedStampPhrase}
                <PassportIdentityChip
                  phrase={parsedStampPhrase}
                  caption="ZipList will stamp this Passport"
                />
              {:else if stampPhraseInput.trim()}
                <p class="text-xs font-bold text-[#5c514a]" aria-live="polite">
                  Needs all 4 words with dashes.
                </p>
              {/if}
            </div>
          {/if}
        </div>

        <div class="space-y-1.5 pt-0.5">
          <button
            type="button"
            class="zl-pitch-cta"
            disabled={isStartingCheckout}
            on:click={handleCheckout}
          >
            <span aria-hidden="true">✦</span>
            <span>
              {isStartingCheckout
                ? "Starting checkout..."
                : stampIdentity
                  ? `Stamp ${stampIdentity.name}`
                  : CONTRIBUTOR_COPY.ctaButton}
            </span>
          </button>
          <p class="text-center text-xs font-bold text-[#525252]">
            {CONTRIBUTOR_COPY.priceLine}
          </p>
        </div>

        <button
          type="button"
          class="zl-pitch-secondary zl-passport-code-link"
          on:click={showRedeem}
        >
          {CONTRIBUTOR_COPY.redeemButton}
        </button>
      {/if}
    </div>
  </div>

  <button
    type="button"
    class="modal-backdrop"
    aria-label="Close Passport modal"
    tabindex="-1"
    on:click={handleClose}
  ></button>
</dialog>

{#if showConfetti}
  <Confetti duration={2000} on:complete={() => (showConfetti = false)} />
{/if}

<style>
  /* Mascot slot sizing inside pitch hero (matches TalkType canon) */
  .zl-pitch-hero :global(.mascot) {
    --mascot-size-mobile: 56px;
    --mascot-size-sm: 64px;
    --mascot-size-md: 64px;
    --mascot-size-lg: 64px;
    --mascot-ink-pad: 0%;
    width: var(--mascot-size-mobile);
    height: var(--mascot-size-mobile);
    margin-bottom: 0;
  }

  @media (min-width: 640px) {
    .zl-pitch-hero :global(.mascot) {
      width: var(--mascot-size-sm);
      height: var(--mascot-size-sm);
    }
  }

  /* One chunky action, gold like the Save pill. The card is the copy action. */
  .zl-passport-gold-btn {
    display: flex;
    width: 100%;
    min-height: 3rem;
    align-items: center;
    justify-content: center;
    border: 2px solid #1e1714;
    border-radius: 1rem;
    background: #ffbe0b;
    color: #1e1714;
    font-size: 1rem;
    font-weight: 900;
    letter-spacing: -0.01em;
    box-shadow: 3px 3px 0 #1e1714;
    transition:
      background-color 150ms ease,
      transform 150ms ease,
      box-shadow 150ms ease;
  }

  .zl-passport-gold-btn:hover {
    background: #ffd04a;
    transform: translateY(-1px);
    box-shadow: 4px 4px 0 #1e1714;
  }

  .zl-passport-gold-btn:active {
    background: #f2ac00;
    transform: translateY(1px);
    box-shadow: 1px 1px 0 #1e1714;
  }

  .zl-passport-gold-btn:focus-visible {
    outline: 2px solid #ff6ac2;
    outline-offset: 3px;
  }

  /* Once emailed, switch the button to brand pink so the sent state lands at a glance. */
  .zl-passport-gold-btn.is-sent {
    background: var(--zl-footer-pass-bg, #ff6ac2);
  }

  .zl-passport-gold-btn.is-sent:hover {
    background: var(--zl-footer-pass-hover-bg, #ff7ecd);
  }

  .zl-passport-gold-btn.is-sent:active {
    background: #f052ac;
  }

  /* The Passport panel fits; if a short phone scrolls, no bar cuts the card. */
  .zl-passport-scroll {
    scrollbar-width: none;
    scrollbar-gutter: auto;
  }

  .zl-passport-scroll::-webkit-scrollbar {
    display: none;
  }
</style>
