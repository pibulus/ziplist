<script>
  /**
   * ZipList's Passport v2 card wrapper.
   *
   * Everything visual & interactive — markup, CSS, skins, palette, stamps,
   * 3D flip, pointer holofoil, in-place DOM patching — comes from
   * `$lib/softstack-passport`. This thin wrapper owns only Svelte props and
   * ZipList's adapters (sync URL, local QR, clipboard, sound, haptics,
   * confetti, custom avatar storage).
   */
  import { onMount } from "svelte";
  import { browser } from "$app/environment";
  import {
    cardSeedFor,
    generateMemberIdentity,
    mountPassportCard,
    parseFourWordPasskey,
    PREVIEW_PHRASE,
    PREVIEW_SEED,
    renderMembershipCard,
    selectNamedSkin,
    selectSkin,
  } from "$lib/softstack-passport/index.js";
  import "$lib/softstack-passport/card.css";
  import {
    buildDeviceSyncUrl,
    renderQrDataUrl,
  } from "$lib/services/realtime/qrHandshakeService.js";
  import { readStoredSupporterCode } from "$lib/services/vaultHashStorage.js";
  import Confetti from "$lib/components/ui/Confetti.svelte";
  import { soundService } from "$lib/services/infrastructure/soundService.js";
  import { hapticService } from "$lib/services/infrastructure/hapticService.js";
  import { copyTextToClipboard } from "$lib/services/infrastructure/clipboard.js";

  export let vaultHash = "";
  export let passportCode = "";
  export let passportPhrase = "";
  export let skinName = "";
  export let isPreview = false;
  export let termLabel = "";
  export let statusLabel = "";
  export let stamps = [];

  const AVATAR_KEY = "ziplist_passport_custom_avatar_v1";
  const MAX_CUSTOM_AVATAR_LEN = 120_000;
  const CUSTOM_AVATAR_RE =
    /^data:image\/(webp|jpeg|png|gif);base64,[a-z0-9+/=\s]+$/i;

  let avatarModule = null;
  let avatarModulePromise = null;

  function loadAvatarModule() {
    if (avatarModule) return Promise.resolve(avatarModule);
    if (!avatarModulePromise) {
      avatarModulePromise = import("$lib/softstack-passport/avatar.js")
        .then((mod) => {
          avatarModule = mod;
          return mod;
        })
        .catch((error) => {
          avatarModulePromise = null;
          throw error;
        });
    }
    return avatarModulePromise;
  }

  function peekStoredCustomAvatar() {
    if (!browser) return "";
    try {
      const raw = window.localStorage.getItem(AVATAR_KEY) || "";
      const clean = raw.trim();
      return CUSTOM_AVATAR_RE.test(clean) && raw.length <= MAX_CUSTOM_AVATAR_LEN
        ? clean
        : "";
    } catch {
      return "";
    }
  }

  let hostEl;
  let controller = null;
  let storedPassportCode = "";
  let customAvatarUri = "";
  let passportQrImageUrl = "";
  let previousQrUrl = "";
  let showTapBurst = false;
  let tapBurstKey = 0;
  let burstTargetEl = null;

  function resolvePhrase(preview, phraseProp, codeProp) {
    if (preview) return PREVIEW_PHRASE;
    return (
      parseFourWordPasskey(phraseProp)?.phrase ||
      parseFourWordPasskey(codeProp)?.phrase ||
      ""
    );
  }

  function resolveIdentity(preview, hash, codeProp, phrase) {
    if (preview) {
      return generateMemberIdentity("", "", { phrase: PREVIEW_PHRASE });
    }
    return generateMemberIdentity(hash, codeProp, { phrase });
  }

  function resolveSeed(preview, phrase, hash) {
    if (preview) return PREVIEW_SEED;
    return cardSeedFor(phrase, hash);
  }

  function resolveAvatar(seed, style) {
    if (!isPreview && customAvatarUri) return customAvatarUri;
    const targetSeed = seed || "ziplist";
    if (avatarModule) {
      return avatarModule.buildPassportAvatar(targetSeed, style);
    }
    return loadAvatarModule()
      .then((mod) => mod.buildPassportAvatar(targetSeed, style))
      .catch(() => "");
  }

  // SSR first-paint markup (render-once; controller patches in place post-mount).
  const initPhrase = resolvePhrase(isPreview, passportPhrase, passportCode);
  const initSeed = resolveSeed(isPreview, initPhrase, vaultHash);
  const initIdentity = resolveIdentity(
    isPreview,
    vaultHash,
    passportCode,
    initPhrase,
  );
  const initSkin = skinName
    ? selectNamedSkin(skinName, initSeed)
    : selectSkin(initSeed);
  const initialMarkup = renderMembershipCard({
    identity: initIdentity,
    skin: initSkin,
    appName: "ZipList",
    appSlug: "ziplist",
    isPreview,
    avatarUri: "",
    customAvatar: false,
    qrImageUrl: "",
    termLabel,
    statusLabel,
    stamps,
  });

  $: effectivePassportCode = passportCode || storedPassportCode;
  $: effectivePhrase = resolvePhrase(
    isPreview,
    passportPhrase,
    effectivePassportCode,
  );
  $: cardSeed = resolveSeed(isPreview, effectivePhrase, vaultHash);
  $: identity = resolveIdentity(
    isPreview,
    vaultHash,
    effectivePassportCode,
    effectivePhrase,
  );

  // Preview cards carry ZERO QR. Unlocked cards encode the 4-word passkey locally.
  $: passportSyncUrl =
    !isPreview && effectivePhrase ? buildDeviceSyncUrl(effectivePhrase) : "";

  $: if (passportSyncUrl !== previousQrUrl) {
    previousQrUrl = passportSyncUrl;
    if (!passportSyncUrl) {
      passportQrImageUrl = "";
    } else {
      const targetUrl = passportSyncUrl;
      renderQrDataUrl(targetUrl, { size: 256 })
        .then((dataUrl) => {
          if (previousQrUrl === targetUrl) {
            passportQrImageUrl = dataUrl;
          }
        })
        .catch((error) => {
          console.warn("[MembershipCard] Local QR render failed:", error);
          if (previousQrUrl === targetUrl) {
            passportQrImageUrl = "";
          }
        });
    }
  }

  $: controller?.update({
    identity,
    cardSeed,
    skinName,
    appName: "ZipList",
    appSlug: "ziplist",
    isPreview,
    avatarUri: !isPreview && customAvatarUri ? customAvatarUri : undefined,
    customAvatar: Boolean(!isPreview && customAvatarUri),
    qrImageUrl: isPreview ? "" : passportQrImageUrl,
    termLabel,
    statusLabel,
    stamps,
    disableStampBook: true,
  });

  function refreshStoredCode() {
    storedPassportCode = readStoredSupporterCode();
  }

  async function handleCopyPhrase(phrase) {
    const success = await copyTextToClipboard(phrase);
    if (success) {
      soundService?.copySuccess?.({ force: true });
      hapticService?.notification?.("success") ||
        hapticService?.impact?.("medium");
      window.dispatchEvent(
        new CustomEvent("ziplist:toast", {
          detail: { message: "4-word passkey copied", type: "success" },
        }),
      );
      return true;
    }
    soundService?.locked?.();
    window.dispatchEvent(
      new CustomEvent("ziplist:toast", {
        detail: {
          message: "Copy unavailable — select passkey manually",
          type: "warning",
        },
      }),
    );
    return false;
  }

  async function handleAvatarFile(file) {
    try {
      const mod = await loadAvatarModule();
      const dataUri = await mod.compressAvatarImageFile(file, 128);
      customAvatarUri = mod.saveCustomPassportAvatar(
        dataUri,
        undefined,
        AVATAR_KEY,
      );
      window.dispatchEvent(new CustomEvent("ziplist-passport-avatar-changed"));
      soundService?.play?.("bloom") || soundService?.select?.();
      hapticService?.impact?.("light") || hapticService?.selection?.();
    } catch (err) {
      console.warn("[MembershipCard] Custom avatar upload failed:", err);
    }
  }

  async function handleAvatarReset() {
    try {
      const mod = await loadAvatarModule();
      mod.clearCustomPassportAvatar(undefined, AVATAR_KEY);
    } catch {
      try {
        window.localStorage.removeItem(AVATAR_KEY);
      } catch {
        // Storage unavailable
      }
    }
    customAvatarUri = "";
    window.dispatchEvent(new CustomEvent("ziplist-passport-avatar-changed"));
    soundService?.play?.("bloom") || soundService?.select?.();
    hapticService?.impact?.("light") || hapticService?.selection?.();
  }

  onMount(() => {
    refreshStoredCode();
    customAvatarUri = peekStoredCustomAvatar();
    window.addEventListener("ziplist-passport-changed", refreshStoredCode);

    controller = mountPassportCard(
      hostEl,
      {
        identity,
        cardSeed,
        skinName,
        appName: "ZipList",
        appSlug: "ziplist",
        isPreview,
        avatarUri: !isPreview && customAvatarUri ? customAvatarUri : "",
        customAvatar: Boolean(!isPreview && customAvatarUri),
        qrImageUrl: isPreview ? "" : passportQrImageUrl,
        termLabel,
        statusLabel,
        stamps,
        disableStampBook: true,
      },
      {
        resolveAvatar,
        onCopy: handleCopyPhrase,
        onShuffle({ cardEl }) {
          soundService?.play?.("bloom") || soundService?.select?.();
          hapticService?.impact?.("light") || hapticService?.selection?.();
          burstTargetEl = cardEl;
          tapBurstKey += 1;
          showTapBurst = true;
        },
        onFlip() {
          soundService?.select?.();
          hapticService?.impact?.("light") || hapticService?.selection?.();
        },
        onAvatarFile: handleAvatarFile,
        onAvatarReset: handleAvatarReset,
      },
    );

    return () => {
      window.removeEventListener("ziplist-passport-changed", refreshStoredCode);
      controller?.destroy();
      controller = null;
    };
  });
</script>

<div bind:this={hostEl} class="passport-card-host" style="display: contents">
  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
  {@html initialMarkup}
</div>

{#if showTapBurst}
  {#key tapBurstKey}
    <Confetti
      targetSelector={burstTargetEl}
      kind="confetti"
      particleCount={14}
      duration={1200}
      on:complete={() => (showTapBurst = false)}
    />
  {/key}
{/if}
