<script lang="ts">
  import { pastBriefView } from '#lib/mine.ts';
  import { ui } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  import BriefCard from '#lib/ui/mine/BriefCard.svelte';
  import Icon from '#lib/ui/Icon.svelte';

  let { data } = $props();
  const v = $derived(data.brief ? pastBriefView(data.brief, data.shell.zone) : null);
</script>

<svelte:head><title>{v ? v.title : W.briefNotReady.title}{W.titleSuffix}</title></svelte:head>

<svelte:boundary onerror={() => (ui.status = W.wentWrong)}>
  <div class="page">
    <a class="back" href="/"><Icon name="back" size={20} />{W.back('mine')}</a>
    {#if v && data.brief}
      <BriefCard view={v} heading="h1" make={false} />
      {#if data.brief.truncated}<p class="meta">{W.moreNotShown}</p>{/if}
    {:else}
      <h1 class="title">{W.briefNotReady.title}</h1>
      <p class="line">{W.briefNotReady.body}</p>
      <a class="btn btn-main" href="/">{W.briefNotReady.goToMine}</a>
    {/if}
  </div>
  {#snippet failed()}<h1 class="title">{W.wentWrong}</h1>{/snippet}
</svelte:boundary>

<style>
  .page { max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: start; }
  .page > :global(.card) { justify-self: stretch; }
  .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--target); font: 700 var(--t-button)/var(--lh-button) var(--font-app); text-decoration: none; margin-top: calc(var(--space-2) * -1); }
</style>
