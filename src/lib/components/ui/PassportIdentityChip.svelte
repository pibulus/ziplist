<script>
  import { browser } from "$app/environment";
  import {
    cardSeedFor,
    generateMemberIdentity,
    parseFourWordPasskey,
    selectSkin,
  } from "$lib/softstack-passport/index.js";

  export let phrase = "";
  export let caption = "Matched Passport";

  let avatarUri = "";
  let avatarReqSeq = 0;

  $: parsedPhrase = parseFourWordPasskey(phrase)?.phrase || "";
  $: seed = parsedPhrase ? cardSeedFor(parsedPhrase) : "";
  $: identity = parsedPhrase
    ? generateMemberIdentity("", "", { phrase: parsedPhrase })
    : null;
  $: skin = seed ? selectSkin(seed) : null;

  $: if (browser && seed && skin) {
    const seq = ++avatarReqSeq;
    const targetSeed = seed;
    const targetStyle = skin.avatarStyle;
    import("$lib/softstack-passport/avatar.js")
      .then((mod) => {
        if (seq !== avatarReqSeq) return;
        avatarUri = mod.buildPassportAvatar(targetSeed, targetStyle);
      })
      .catch(() => {
        if (seq === avatarReqSeq) avatarUri = "";
      });
  } else {
    avatarReqSeq += 1;
    avatarUri = "";
  }
</script>

{#if identity && skin}
  <div
    class="flex items-center gap-2.5 rounded-xl border-2 border-[#1e1714] px-3 py-2 text-left shadow-[2px_2px_0px_#1e1714]"
    style:background={`linear-gradient(135deg, ${skin.palette.bg.join(", ")})`}
    style:color={skin.palette.ink}
    aria-live="polite"
  >
    <div
      class="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border-[1.5px] border-[#1e1714] bg-[#fffef7]"
    >
      {#if avatarUri}
        <img src={avatarUri} alt="" class="h-full w-full object-cover" />
      {:else}
        <span class="text-xs font-black text-[#1e1714]">
          {identity.initials}
        </span>
      {/if}
    </div>
    <div class="min-w-0 flex-1 leading-tight">
      <p class="truncate text-xs font-black">
        {identity.name}
      </p>
      <p
        class="text-[11px] font-bold leading-snug"
        style:color={skin.palette.inkSoft || skin.palette.ink}
      >
        {caption}
      </p>
    </div>
  </div>
{/if}
