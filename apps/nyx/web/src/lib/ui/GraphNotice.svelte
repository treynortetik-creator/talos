<script lang="ts">
  // What the graph says when it could not be drawn: busy, slow, too big, or not readable. A button asks again (a full page load, so it works with scripts off too);
  // too big has the list as its way out. The words are the ones in words-explore.ts.
  import { page } from '$app/state';
  import { W } from '#lib/words.ts';

  let { screen }: { screen: 'busy' | 'slow' | 'toolarge' | 'failed' } = $props();
  const w = W.explore;
  const say = $derived(screen === 'busy' ? w.graphBusy : screen === 'slow' ? w.graphSlow : screen === 'toolarge' ? w.tooMany : w.graphFailed);
</script>

<section class="panel notice" aria-label={w.graphName}>
  <p class="read" role="status">{say}</p>
  <div class="actions">
    {#if screen === 'toolarge'}
      <a class="btn btn-main" href="/explore">{w.seeList}</a>
    {:else}
      <a class="btn btn-main" href={page.url.pathname + page.url.search} data-sveltekit-reload>{w.retry}</a>
      <a class="btn" href="/explore">{w.seeList}</a>
    {/if}
  </div>
</section>

<style>
  .notice { display: grid; gap: var(--space-3); justify-items: start; }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  @media (max-width: 699.98px) { .actions, .actions .btn { width: 100%; } .actions { flex-direction: column; } }
</style>
