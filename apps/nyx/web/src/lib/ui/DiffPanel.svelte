<script lang="ts">
  // One side of a change: the rows of diffview.ts. A change is told by more than colour: what goes away is crossed out and what is new is underlined, and a screen
  // reader is told which (the words "Removed:" and "Added:", said before the marked words). Text only, never HTML.
  import type { Row } from '#lib/diffview.ts';
  import { W } from '#lib/words.ts';

  let { rows, heading, id, tail = '' }: { rows: Row[]; heading: string; id: string; tail?: string } = $props();
</script>

<section class="panel diff" aria-labelledby={id}>
  <h2 {id} class="small-head">{heading}</h2>
  <div class="text read">
    {#each rows as r, i (i)}
      {#if r.kind === 'gap'}
        <p class="gap" aria-hidden="true">&hellip;</p>
      {:else}
        <p class={r.kind}>
          {#each r.segs as s, k (k)}{#if s.mark && r.kind === 'gone'}<del><span class="sr-only">{W.review.removed}</span>{s.text}</del>{:else if s.mark && r.kind === 'new'}<ins><span class="sr-only">{W.review.added}</span>{s.text}</ins>{:else}{s.text}{/if}{/each}
        </p>
      {/if}
    {/each}
    {#if rows.length === 0}<p class="quiet">{W.review.noWords}</p>{/if}
  </div>
  {#if tail}<p class="meta">{tail}</p>{/if}
</section>

<style>
  .diff { display: grid; gap: var(--space-3); align-content: start; min-width: 0; }
  .text { display: grid; gap: var(--space-2); overflow-wrap: anywhere; }
  .text p { white-space: pre-wrap; min-height: 1lh; margin: 0; }
  .gap { color: var(--text-quiet); }
  del { text-decoration: line-through; text-decoration-thickness: var(--stroke); background: var(--brick-tint); color: var(--brick); border-radius: var(--nudge); }
  ins { text-decoration: underline; text-decoration-thickness: var(--stroke); text-underline-offset: var(--focus-width); font-weight: 600; background: var(--lake-tint); color: var(--lake-on-tint); border-radius: var(--nudge); }
</style>
