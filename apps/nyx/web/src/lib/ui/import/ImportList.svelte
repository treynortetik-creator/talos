<script lang="ts">
  // The notes of an import, one kind at a time (New, Changed, Same, Not brought in, Held back, Repeats): path and title and the reason, 50 at a time by the core's cursor.
  // Every tab and the "next" are links, so this works with scripts off. Never a page's own words.
  import { page } from '$app/state';
  import { tabsOf, type Show } from '#lib/import.ts';
  import type { ImportCounts } from '#lib/server/types-import.ts';
  import type { ImportItem } from '#lib/server/types-import.ts';
  import { W } from '#lib/words.ts';

  let { id, counts, show, items, nextCursor }: { id: string; counts: ImportCounts; show: Show | null; items: ImportItem[]; nextCursor: string | null } = $props();
  const w = W.import.check;
  const tabs = $derived(tabsOf(counts));
  const href = (k: Show, cursor: string | null = null): string => `/import/${id}?show=${k}${cursor ? `&cursor=${cursor}` : ''}`;
  const onLaterPage = $derived(page.url.searchParams.has('cursor'));
</script>

<section class="panel notes" aria-labelledby="notes-h">
  <h2 id="notes-h" class="section">{w.list}</h2>
  <nav aria-label={w.tabsLabel}>
    <ul class="tabs">
      {#each tabs as t (t.key)}
        <li><a class="tab" class:on={t.key === show} aria-current={t.key === show ? 'true' : undefined} href={href(t.key)}>{w.tab(t.label, t.n)}</a></li>
      {/each}
    </ul>
  </nav>
  {#if items.length}
    <ul class="rows">
      {#each items as it (it.path)}
        <li>
          <p class="path">{it.path}</p>
          {#if it.title && it.title !== it.path}<p class="meta">{it.title}</p>{/if}
          {#if w.rowReason(it.reason)}<p class="meta">{w.rowReason(it.reason)}</p>{/if}
        </li>
      {/each}
    </ul>
  {:else}
    <p class="read">{w.noneInTab}</p>
  {/if}
  {#if show && (nextCursor || onLaterPage)}
    <div class="more">
      {#if nextCursor}<a class="btn" href={href(show, nextCursor)}>{w.next}</a>{/if}
      {#if onLaterPage}<a class="btn" href={href(show)}>{w.first}</a>{/if}
    </div>
  {/if}
</section>

<style>
  .notes { display: grid; gap: var(--space-3); }
  .tabs { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .tab { display: inline-flex; align-items: center; min-height: var(--target); padding: 0 var(--space-3); border: var(--hairline) solid var(--edge); border-radius: var(--corner); color: var(--text); text-decoration: none; font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); }
  .tab.on { background: var(--lake); border-color: var(--lake); color: var(--on-lake); font-weight: 700; }
  .rows > li { padding: var(--space-3) 0; display: grid; gap: var(--space-1); }
  .path { font-weight: 700; min-width: 0; }
  .more { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  @media (max-width: 699.98px) { .more .btn { width: 100%; } }
</style>
