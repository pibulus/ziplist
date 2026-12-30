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
  import { Mascot } from "$lib/components/ui";
  import MembershipCard from "$lib/components/ui/MembershipCard.svelte";
  import PassportIdentityChip from "$lib/components/ui/PassportIdentityChip.svelte";
  import SyncPresence from "$lib/components/ui/SyncPresence.svelte";
  import Confetti from "$lib/components/ui/Confetti.svelte";
  import {
    generateMemberIdentity,
    parseFourWordPasskey,
  } from "$lib/softstack-passport/identity.js";
  import { CONTRIBUTOR_COPY } from "$lib/config/pricing.js";
  import {
    getVaultHash,
    readStoredSupporterCode,
    saveStoredSupporterCode,
  } from "$lib/services/vaultHashStorage.js";
  import { extractPairingInput } from "$lib/services/realtime/qrHandshakeService.js";
  import { deviceSyncStore } from "$lib/services/realtime/deviceSyncStore.js";
  import { hydrateContributorPassport } from "$lib/services/contributorPass.js";
  import {
    applyPasskeyInputEvent,
    toEmailAvatarDataUri,
  } from "$lib/services/realtime/passkeyInput.js";
  import { soundService } from "$lib/services/infrastructure/soundService.js";
  import { hapticService } from "$lib/services/infrastructure/hapticService.js";
  import {
    formatPassportSyncStatus,
    formatPassportTermLabel,
  } from "$lib/utils/passportUi.js";

  const MAX_PASSPORT_CODE_LENGTH = 160;
  const AVATAR_KEY = "ziplist_passport_custom_avatar_v1";

  let status = "checking"; // "checking" | "manual" | "importing" | "ready"
  let passportCode = "";
  let vaultHash = "";
  let manualCode = "";
  let errorMessage = "";
  let showConfetti = false;
  let justSynced = false;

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
  let stampsFetchSeq = 0;

  let showEmailForm = false;
  let emailInput = "";
  let emailError = "";
  let isSendingEmail = false;
  let emailSent = false;
  let emailInputEl;

  let confirmingDisconnect = false;
  let isStartingCheckout = false;
  let isHydratingPassport = false;
  let hydrationStatus = "idle";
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

  $: parsedPhrase = parseFourWordPasskey(passportCode)?.phrase || "";
  $: hasPasskey = Boolean(parsedPhrase);
  $: isUnlockedView = Boolean($isContributor || passportCode);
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
      // Fail open
    }
  }

  function syncStoredPassport() {
    if (!browser) return;
    const term = readContributorTerm();
    passportExpiry = term.expiry;
    passportIsLifetime = term.isLifetime;
    passportStamps = readContributorStamps();
    const stored = readStoredSupporterCode();
    passportCode = stored || "";
    const seed = stored || ($isContributor ? "contributor-active" : "");
    if (seed) {
      void getVaultHash(seed).then((h) => {
        vaultHash = h;
      });
      status = "ready";
    } else {
      vaultHash = "";
      status = "manual";
    }
  }

  async function redeemAndLink(rawInput) {
    const extracted = extractPairingInput(rawInput);
    const candidateCode = extracted?.code || rawInput.trim();
    const candidateSyncPhrase = extracted?.phrase || "";

    if (!candidateCode) {
      return {
        ok: false,
        error: "Enter a 4-word passkey to link this device.",
      };
    }

    const response = await fetch("/api/contributor/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: candidateCode }),
    });
    const payload = await response.json().catch(() => ({}));

    if (!response.ok || !payload.valid) {
      return {
        ok: false,
        error: payload.error || "Check the 4-word passkey and try once more.",
      };
    }

    const savedCode = saveStoredSupporterCode(
      payload.phrase || payload.code || candidateCode,
    );
    setContributorStatus(true, payload.token || null);
    deviceSyncStore.pairWithPhrase(candidateSyncPhrase || "");
    passportCode = savedCode;
    const term = readContributorTerm(payload.token || undefined);
    passportExpiry = term.expiry;
    passportIsLifetime = term.isLifetime;
    passportStamps =
      Array.isArray(payload.visaStamps) && payload.visaStamps.length > 0
        ? payload.visaStamps
        : readContributorStamps(payload.token || undefined);
    vaultHash = await getVaultHash(savedCode);
    await deviceSyncStore.enableSync();
    window.history.replaceState({}, "", "/passport");
    return { ok: true };
  }

  async function importPassport(nextInput = manualCode) {
    errorMessage = "";
    const trimmed = nextInput.trim();
    if (!trimmed) {
      errorMessage = "Enter a 4-word passkey.";
      status = "manual";
      return;
    }

    status = "importing";
    try {
      const result = await redeemAndLink(trimmed);
      if (!result.ok) {
        status = passportCode ? "ready" : "manual";
        errorMessage = result.error;
        return;
      }

      manualCode = "";
      status = "ready";
      justSynced = true;
      showConfetti = true;
      soundService?.fanfare?.({ force: true });
      hapticService?.notification?.("success");
    } catch (error) {
      console.error("Passport import failed:", error);
      status = passportCode ? "ready" : "manual";
      errorMessage = "Check the connection and try once more.";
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
    }
  }

  async function toggleUnifyForm() {
    unifyError = "";
    showUnifyForm = !showUnifyForm;
    if (showUnifyForm) {
      showEmailForm = false;
      showWordsForm = false;
      await tick();
      unifyInputEl?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      unifyInputEl?.focus();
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
    stampPhraseInputEl?.scrollIntoView?.({
      behavior: "smooth",
      block: "nearest",
    });
    stampPhraseInputEl?.focus();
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

      const savedCode = saveStoredSupporterCode(payload.phrase);
      setContributorStatus(true, payload.token || token);
      passportCode = savedCode;
      const term = readContributorTerm(payload.token || undefined);
      passportExpiry = term.expiry;
      passportIsLifetime = term.isLifetime;
      passportStamps =
        Array.isArray(payload.visaStamps) && payload.visaStamps.length > 0
          ? payload.visaStamps
          : readContributorStamps(payload.token || undefined);
      vaultHash = await getVaultHash(savedCode);
      await deviceSyncStore.enableSync();

      unifyInput = "";
      showUnifyForm = false;
      justSynced = true;
      showConfetti = true;
      soundService?.fanfare?.({ force: true });
      hapticService?.notification?.("success");
    } catch {
      unifyError = "Unify paused — check connection and try once more.";
    } finally {
      unifyBusy = false;
    }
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
    } catch {
      wordsError = "Passkey check needs one more try in a moment.";
    } finally {
      wordsBusy = false;
    }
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
    }
  }

  async function handleEmailPassport() {
    if (!browser || isSendingEmail) return;
    const targetEmail = emailInput.trim();
    const targetCode = passportCode || readStoredSupporterCode();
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
    } catch {
      emailError =
        "Email delivery paused right now. Try once more in a moment.";
    } finally {
      isSendingEmail = false;
    }
  }

  async function handleStartCheckout() {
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
      if (payload.checkoutId && payload.claimToken) {
        try {
          sessionStorage.setItem(
            `ziplist_checkout_claim_${payload.checkoutId}`,
            payload.claimToken,
          );
        } catch {
          errorMessage =
            "Browser storage is blocked (private mode?). Checkout needs storage to deliver the Passport key.";
          return;
        }
      }
      window.location.assign(payload.checkoutUrl);
    } catch (error) {
      console.error("Failed to start contributor checkout:", error);
      errorMessage = "Checkout needs one more try in a moment.";
    } finally {
      isStartingCheckout = false;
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
    status = "manual";
    soundService?.select?.();
  }

  async function hydrateMissingPasskey() {
    if (!browser) return;
    syncStoredPassport();
    if (parseFourWordPasskey(passportCode)?.phrase) {
      hydrationStatus = "ready";
      isHydratingPassport = false;
      return;
    }
    isHydratingPassport = true;
    hydrationStatus = "loading";
    try {
      const result = await hydrateContributorPassport();
      syncStoredPassport();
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

  onMount(() => {
    if (!browser) return;
    window.addEventListener("ziplist-passport-changed", syncStoredPassport);

    const rawHref = window.location.href;
    const incoming = extractPairingInput(rawHref);
    if (incoming?.code) {
      window.history.replaceState({}, "", "/passport");
      void importPassport(rawHref);
      return () =>
        window.removeEventListener(
          "ziplist-passport-changed",
          syncStoredPassport,
        );
    }

    syncStoredPassport();
    if ($isContributor || passportCode) {
      if (!parseFourWordPasskey(passportCode)?.phrase) {
        void hydrateMissingPasskey();
      }
      void syncRemoteStamps();
    }
    return () =>
      window.removeEventListener(
        "ziplist-passport-changed",
        syncStoredPassport,
      );
  });

  const passportStructuredData = JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebApplication",
        name: "ZipList Passport — Sovereign 4-Word E2EE QR Sync",
        url: "https://ziplist.app/passport",
        image: "https://ziplist.app/og-card.png",
        description:
          "Zero-account end-to-end encrypted checklist sync across phone and computer using a 4-word passkey and pairing QR on the back of your holographic Passport (PBKDF2 + HKDF + AES-GCM-256).",
        applicationCategory: "UtilitiesApplication",
        operatingSystem: "Web, iOS, Android, macOS, Windows, Linux",
        inLanguage: "en",
        isAccessibleForFree: true,
        offers: {
          "@type": "Offer",
          price: "29",
          priceCurrency: "AUD",
          description:
            "One-year ZipList Passport (A$29 for 365 days, zero auto-renewing subscription)",
        },
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          {
            "@type": "ListItem",
            position: 1,
            name: "ZipList",
            item: "https://ziplist.app/",
          },
          {
            "@type": "ListItem",
            position: 2,
            name: "ZipList Passport",
            item: "https://ziplist.app/passport",
          },
        ],
      },
    ],
  });
  const jsonLdScript =
    '<script type="application/ld+json">' +
    passportStructuredData +
    "</" +
    "script>";
</script>

<svelte:head>
  <title>ZipList Passport — 4-Word E2EE Device Sync | ZipList</title>
  <meta
    name="description"
    content="Link phone and computer checklists without an account. ZipList Passport uses a 4-word passkey and pairing QR on the back for end-to-end encrypted sync."
  />
  <link rel="canonical" href="https://ziplist.app/passport" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="ZipList" />
  <meta
    property="og:title"
    content="ZipList Passport — 4-Word E2EE Device Sync"
  />
  <meta
    property="og:description"
    content="Link phone and computer checklists without an account using a 4-word passkey or pairing QR on the back."
  />
  <meta property="og:url" content="https://ziplist.app/passport" />
  <meta property="og:image" content="https://ziplist.app/og-card.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
  {@html jsonLdScript}
</svelte:head>

<main
  class="flex min-h-[100dvh] items-center justify-center bg-[#fffaef] px-4 py-8 text-[#1e1714] sm:px-6 sm:py-12"
>
  <div
    class="relative w-full max-w-md rounded-3xl border-2 border-[#1e1714] bg-[#fffdf5] p-5 text-center shadow-[4px_4px_0px_#1e1714] sm:p-6"
  >
    <!-- Squishy Close Button (returns to /) -->
    <a
      href="/"
      class="absolute right-3.5 top-3.5 flex h-10 w-10 items-center justify-center rounded-full border-2 border-[#1e1714] text-sm font-black shadow-[1.5px_1.5px_0px_#1e1714] transition-all active:scale-95"
      style:background="var(--zl-modal-close-bg, #ff5ca8)"
      style:color="var(--zl-modal-close-ink, #1e1714)"
      aria-label="Back to ZipList"
    >
      ✕
    </a>

    <!-- Mascot -->
    <div
      class="zl-passport-page-hero mx-auto mb-2 flex h-16 w-16 justify-center"
    >
      <Mascot interactive={false} aura={false} float={false} />
    </div>

    <!-- Title Header -->
    <div class="mb-4 space-y-1">
      <h1 class="text-2xl font-black tracking-tight text-[#1e1714] sm:text-3xl">
        {#if isUnlockedView}
          {#if justSynced}
            🎉 Device <span class="zl-marker">Linked!</span>
          {:else if hasPasskey || isHydratingPassport}
            Passport <span class="zl-marker">Ready</span>
          {:else}
            Link <span class="zl-marker">Passport</span>
          {/if}
        {:else}
          Connect <span class="zl-marker">Passport</span>
        {/if}
      </h1>
      <p class="text-xs font-bold text-[#5c514a] sm:text-sm">
        {#if isUnlockedView}
          {#if hasPasskey}
            Tap passkey to copy · flip for QR
          {:else if isHydratingPassport}
            Loading Passport card…
          {:else if hydrationStatus === "offline"}
            Reconnect once to load this Passport card, or enter a 4-word passkey
            below.
          {:else}
            Enter a 4-word passkey below to finish linking this Passport.
          {/if}
        {:else}
          Flip the Passport on another screen for QR or enter the 4-word passkey
          below.
        {/if}
      </p>
    </div>

    {#if isUnlockedView}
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
        <div class="mt-2">
          <SyncPresence />
        </div>
      {/if}

      <div class="mt-3 space-y-2.5 text-center">
        {#if hasPasskey}
          <button
            type="button"
            class="min-h-12 w-full rounded-xl border-2 border-[#1e1714] px-4 py-3 text-sm font-black text-[#1e1714] shadow-[3px_3px_0_#1e1714] transition-all hover:-translate-y-0.5 hover:shadow-[4px_4px_0_#1e1714] active:translate-y-0.5 active:shadow-[1px_1px_0_#1e1714] {emailSent
              ? 'bg-[#ff6ac2] hover:bg-[#ff7ecd] active:bg-[#f052ac]'
              : 'bg-[#ffbe0b] hover:bg-[#ffd04a] active:bg-[#f2ac00]'}"
            on:click={toggleEmailForm}
            aria-expanded={showEmailForm}
          >
            {emailSent ? "Passport emailed" : "Email Passport"}
          </button>

          {#if showEmailForm}
            <form
              class="flex w-full flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 shadow-[3px_3px_0px_#1e1714]"
              on:submit|preventDefault={handleEmailPassport}
            >
              <label
                for="page-passport-email-input"
                class="text-left text-xs font-black text-[#1e1714]"
              >
                Send Passport card &amp; 4-word passkey (never stored):
              </label>
              <div class="flex gap-1.5">
                <input
                  id="page-passport-email-input"
                  bind:this={emailInputEl}
                  bind:value={emailInput}
                  type="email"
                  required
                  placeholder="hello@domain.com"
                  autocomplete="email"
                  class="min-h-11 min-w-0 flex-1 rounded-xl border-2 border-[#1e1714] bg-[#fffef7] px-3 py-2 text-base font-bold text-[#1e1714] focus:outline-none sm:text-sm"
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
              class="flex w-full flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 text-left shadow-[3px_3px_0px_#1e1714]"
              on:submit|preventDefault={handleUnifyPassport}
            >
              <label
                for="page-passport-unify-input"
                class="text-xs font-black text-[#1e1714]"
              >
                Move ZipList onto another app's 4-word passkey:
              </label>
              <p class="text-[11px] font-bold leading-snug text-[#5c514a]">
                Enter the 4 words from TalkType or another SoftStack Passport.
                Local lists stay safe and re-sync under one shared card.
              </p>
              <input
                id="page-passport-unify-input"
                bind:this={unifyInputEl}
                value={unifyInput}
                on:input={(e) => {
                  unifyInput = applyPasskeyInputEvent(e);
                  unifyError = "";
                }}
                type="text"
                autocapitalize="off"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="go"
                maxlength={MAX_PASSPORT_CODE_LENGTH}
                placeholder="e.g. umbra-scanner-amplify-cosmos"
                class="min-h-11 w-full rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 font-mono text-base font-bold text-[#1e1714] focus:outline-none sm:text-sm"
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
                disabled={unifyBusy || !parsedUnifyPhrase || unifySamePassport}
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
              class="flex w-full flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 shadow-[3px_3px_0px_#1e1714]"
              on:submit|preventDefault={handleWordsRestore}
            >
              <label
                for="page-passport-words-input"
                class="text-left text-xs font-black text-[#1e1714]"
              >
                4-word passkey from another device:
              </label>
              <div class="flex gap-1.5">
                <input
                  id="page-passport-words-input"
                  bind:this={wordsInputEl}
                  value={wordsInput}
                  on:input={(e) => (wordsInput = applyPasskeyInputEvent(e))}
                  type="text"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck="false"
                  maxlength={MAX_PASSPORT_CODE_LENGTH}
                  placeholder="e.g. velvet-octopus-drifts-by"
                  class="min-h-11 min-w-0 flex-1 rounded-xl border-2 border-[#1e1714] bg-[#fffef7] px-3 py-2 text-base font-bold text-[#1e1714] focus:outline-none sm:text-sm"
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
            class="flex w-full flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 shadow-[3px_3px_0px_#1e1714]"
            on:submit|preventDefault={handleWordsRestore}
          >
            <label
              for="page-passport-words-input"
              class="text-left text-xs font-black text-[#1e1714]"
            >
              4-word passkey:
            </label>
            <div class="flex gap-1.5">
              <input
                id="page-passport-words-input"
                bind:this={wordsInputEl}
                value={wordsInput}
                on:input={(e) => (wordsInput = applyPasskeyInputEvent(e))}
                type="text"
                autocapitalize="off"
                autocorrect="off"
                spellcheck="false"
                maxlength={MAX_PASSPORT_CODE_LENGTH}
                placeholder="e.g. velvet-octopus-drifts-by"
                class="min-h-11 min-w-0 flex-1 rounded-xl border-2 border-[#1e1714] bg-[#fffef7] px-3 py-2 text-base font-bold text-[#1e1714] focus:outline-none sm:text-sm"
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
              class="min-h-12 w-full rounded-xl border-2 border-[#1e1714] bg-[#ffbe0b] px-4 py-3 text-sm font-black text-[#1e1714] shadow-[3px_3px_0_#1e1714] transition-all hover:-translate-y-0.5 hover:bg-[#ffd04a] hover:shadow-[4px_4px_0_#1e1714] active:translate-y-0.5 active:bg-[#f2ac00] active:shadow-[1px_1px_0_#1e1714]"
              on:click={hydrateMissingPasskey}
            >
              Retry loading card
            </button>
          {/if}
        {/if}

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
    {:else}
      <!-- Unconnected / Empty state -->
      <div class="mt-2 text-left">
        <form
          class="space-y-3"
          on:submit|preventDefault={() => importPassport(manualCode)}
        >
          <div>
            <label
              for="passport_code_input"
              class="mb-1 block text-xs font-black uppercase tracking-wider text-[#374151]"
            >
              4-Word Passkey
            </label>
            <input
              id="passport_code_input"
              type="text"
              class="min-h-11 w-full rounded-xl border-2 border-[#1e1714] bg-[#fffef7] px-4 font-mono text-base font-bold text-[#1e1714] shadow-[1.5px_1.5px_0px_#1e1714] outline-none transition-all placeholder:text-[#78716c] focus:border-[#ff5ca8] focus:ring-2 focus:ring-pink-200 sm:text-sm"
              placeholder="e.g. velvet-octopus-drifts-by"
              value={manualCode}
              on:input={(e) => (manualCode = applyPasskeyInputEvent(e))}
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              maxlength={MAX_PASSPORT_CODE_LENGTH}
            />
          </div>

          <button
            type="submit"
            class="min-h-12 w-full rounded-xl border-2 border-[#1e1714] bg-[#ff5ca8] px-4 py-3 text-sm font-black text-[#1e1714] shadow-[3px_3px_0px_#1e1714] transition-all hover:-translate-y-0.5 hover:bg-[#ff459b] hover:shadow-[4px_4px_0px_#1e1714] active:translate-y-0.5 active:bg-[#e62e84] active:shadow-[1px_1px_0px_#1e1714] disabled:opacity-60"
            disabled={status === "importing" || !manualCode.trim()}
          >
            {status === "importing" ? "Linking device..." : "Link This Device"}
          </button>
        </form>

        <div
          class="mt-4 space-y-2 border-t border-[#1e1714]/10 pt-3.5 text-center"
        >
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
              class="flex flex-col gap-2 rounded-2xl border-2 border-[#1e1714] bg-[#fffef7] p-3 text-left shadow-[3px_3px_0px_#1e1714]"
            >
              <label
                for="page-stamp-existing-input"
                class="text-xs font-black text-[#1e1714]"
              >
                Stamp an existing 4-word passkey:
              </label>
              <input
                id="page-stamp-existing-input"
                bind:this={stampPhraseInputEl}
                value={stampPhraseInput}
                on:input={(e) => {
                  stampPhraseInput = applyPasskeyInputEvent(e);
                  errorMessage = "";
                }}
                on:keydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleStartCheckout();
                  }
                }}
                type="text"
                autocapitalize="off"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="go"
                maxlength={MAX_PASSPORT_CODE_LENGTH}
                placeholder="e.g. umbra-scanner-amplify-cosmos"
                class="min-h-11 w-full rounded-xl border-2 border-[#1e1714] bg-[#fffdf5] px-3 py-2 font-mono text-base font-bold text-[#1e1714] focus:outline-none sm:text-sm"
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
          <button
            type="button"
            class="min-h-12 w-full rounded-xl border-2 border-[#1e1714] bg-[#ffbe0b] px-4 py-3 text-sm font-black text-[#1e1714] shadow-[3px_3px_0px_#1e1714] transition-all hover:-translate-y-0.5 hover:bg-[#ffd04a] hover:shadow-[4px_4px_0px_#1e1714] active:translate-y-0.5 active:bg-[#f2ac00] active:shadow-[1px_1px_0px_#1e1714] disabled:opacity-60"
            disabled={isStartingCheckout}
            on:click={handleStartCheckout}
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
          <p class="text-xs font-bold text-[#525252]">
            {CONTRIBUTOR_COPY.priceLine}
          </p>
          <p class="pt-1 text-xs font-bold leading-relaxed text-[#525252]">
            Already unlocked? Open <strong>Passport</strong> in the footer on the
            other device for the 4-word passkey or pairing QR.
          </p>
        </div>
      </div>
    {/if}

    {#if errorMessage}
      <p
        class="mt-3 rounded-xl border-2 border-[#1e1714] bg-[#fffef7] p-2.5 text-xs font-black text-[#8f3a28]"
        aria-live="polite"
      >
        {errorMessage}
      </p>
    {/if}

    <nav
      aria-label="ZipList navigation"
      class="mt-5 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 border-t border-[#1e1714]/10 pt-3 text-[11px] font-bold text-[#525252]"
    >
      <a href="/" class="hover:text-[#1e1714] hover:underline">Lists</a>
      <span aria-hidden="true">·</span>
      <a href="/about" class="hover:text-[#1e1714] hover:underline">About</a>
      <span aria-hidden="true">·</span>
      <a
        href="/privacy.html"
        target="_blank"
        rel="noopener noreferrer"
        class="hover:text-[#1e1714] hover:underline">Privacy</a
      >
    </nav>
  </div>

  {#if showConfetti}
    <Confetti duration={2200} on:complete={() => (showConfetti = false)} />
  {/if}
</main>

<style>
  .zl-passport-page-hero :global(.mascot) {
    --mascot-size-mobile: 64px;
    --mascot-size-sm: 64px;
    --mascot-size-md: 64px;
    --mascot-size-lg: 64px;
    --mascot-ink-pad: 0%;
    width: 64px;
    height: 64px;
    margin-bottom: 0;
  }
</style>
