<script lang="ts">
  import { graphListView } from '#lib/graph-list.ts';
  import { W } from '#lib/words.ts';
  import GraphExplorer from '#lib/ui/GraphExplorer.svelte';
  import GraphNotice from '#lib/ui/GraphNotice.svelte';

  let { data } = $props();
  const w = W.explore;
  const view = $derived(data.screen === 'graph' ? graphListView(data.data) : null);
</script>

<svelte:head><title>{w.graphName}{W.titleSuffix}</title></svelte:head>

<div class="graph">
  <header class="head">
    <h1 class="title">{w.graphName}</h1>
    <a class="back" href="/explore">{w.backToList}</a>
  </header>

  {#if data.screen === 'graph' && view}
    {#if view.empty}
      <p class="read" role="status">{w.graphEmpty}</p>
    {:else}
      <p class="meta" id="graph-meta">{view.meta}</p>
      {#if view.truncatedNote}<p class="note note-blue">{view.truncatedNote}</p>{/if}
      {#if view.edgesNote}<p class="meta">{view.edgesNote}</p>{/if}
      <GraphExplorer data={data.data} {view} />
    {/if}
  {:else if data.screen !== 'graph'}
    <GraphNotice screen={data.screen} />
  {/if}
</div>

<style>
  .graph { max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: stretch; min-width: 0; }
  .head { display: grid; gap: var(--space-1); }
  .back { display: inline-flex; align-items: center; min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); }
</style>
