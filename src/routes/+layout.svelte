<script>
  import "../app.css";
  import { onMount } from "svelte";
  import { browser } from "$app/environment";
  import { page } from "$app/stores";
  import Toast from "$lib/components/Toast.svelte";
  import PwaInstallCard from "$lib/components/PwaInstallCard.svelte";
  import { deviceSyncStore } from "$lib/services/realtime/deviceSyncStore.js";
  import { hydrateContributorPassport } from "$lib/services/contributorPass.js";
  import { firstVisitService } from "$lib/services/first-visit/firstVisitService.js";
  import { initServiceWorkerUpdates } from "$lib/services/pwa/serviceWorkerUpdates.js";

  let { children } = $props();

  $effect(() => {
    if (!browser) return;
    const pathname = $page.url?.pathname || "/";
    document.documentElement.lang =
      pathname === "/es" || pathname.startsWith("/es/") ? "es" : "en";
  });

  if (browser) {
    onMount(async () => {
      initServiceWorkerUpdates();
      const handled = deviceSyncStore.init();
      void hydrateContributorPassport();
      if (handled) {
        // A paired device already knows ZipList from the other one. Child
        // onMounts run first, so the intro's timer is already pending here.
        firstVisitService.cancelPendingIntroModal();
        firstVisitService.markIntroAsSeen();
      }
    });
  }
</script>

{@render children()}

<Toast />

<PwaInstallCard
  appName="ZipList"
  tagline="Talk it into a list. Tick it off."
  iconSrc="/icons/icon-192x192.png"
  storagePrefix="ziplist"
/>
