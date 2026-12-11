<script lang="ts">
  // The versions of a page, newest first. The page now is marked and is not a choice; every older one is a link (?v=n), so choosing works with scripts off.
  // The chosen row is told by a thicker edge and a tint, and a screen reader is told it is the current one (aria-current): never by colour alone.
  import { W } from '#lib/words.ts';
  import type { RowView } from '#lib/history.ts';

  let { rows, next, newest }: { rows: RowView[]; next: { href: string; label: string } | null; newest: string | null } = $props();
  const w = W.history;
</script>

<div class="list">
  {#if newest}<a class="textlink" href={newest}>{w.newest}</a>{/if}
  <ul class="rows-list">
    {#each rows as r (r.key)}
      <li>
        {#if r.href}
          <a class="row" href={r.href} aria-current={r.selected ? 'true' : undefined}>
            <strong>{r.title}</strong>
            <span class="meta"><time>{r.when}</time>{#if r.who}. {r.who}{/if}</span>
            {#if r.lines}<span class="meta">{r.lines}</span>{/if}
            {#if r.selected}<span class="sr-only">{w.selected}</span>{/if}
          </a>
        {:else}
          <div class="row">
            <strong>{r.title}</strong>
            <span class="meta"><time>{r.when}</time>{#if r.who}. {r.who}{/if}</span>
            {#if r.lines}<span class="meta">{r.lines}</span>{/if}
            {#if r.current}<span class="chip chip-lake">{w.pageNow}</span>{/if}
          </div>
        {/if}
      </li>
    {/each}
  </ul>
  {#if next}<a class="textlink" href={next.href}>{next.label}</a>{/if}
</div>

<style>
  .list { display: grid; gap: var(--space-3); align-content: start; min-width: 0; justify-items: start; }
  .rows-list { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--space-2); width: 100%; }
  .row { display: grid; gap: var(--space-1); justify-items: start; padding: var(--space-3) var(--space-4); background: var(--surface); border: var(--hairline) solid var(--line); border-radius: var(--corner); color: var(--text); text-decoration: none; min-width: 0; overflow-wrap: anywhere; }
  a.row:hover { background: var(--sunk); }
  a.row[aria-current='true'] { border-width: var(--stroke); border-color: var(--lake); background: var(--lake-tint); padding: calc(var(--space-3) - var(--stroke) + var(--hairline)) calc(var(--space-4) - var(--stroke) + var(--hairline)); }
  .row strong { font: 700 var(--t-app)/var(--lh-app) var(--font-app); }
  .meta { color: var(--text-quiet); }
</style>
