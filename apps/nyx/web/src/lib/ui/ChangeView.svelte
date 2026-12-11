<script lang="ts">
  // A change as two panels (the old words with what goes away crossed out, the new with what is new underlined), and the lines of the other fields that changed.
  import { formatDay, isDay } from '#lib/dates.ts';
  import type { Panels } from '#lib/diffview.ts';
  import type { FieldChange } from '#lib/server/types-reviews.ts';
  import { W } from '#lib/words.ts';
  import DiffPanel from './DiffPanel.svelte';

  /** A field that holds a day is said as one. */
  const said = (f: FieldChange, v: string): string => (f.field === 'review_by' && isDay(v) ? formatDay(v) : v);
  let { panels, left, right, fields = [], legend = '', ids = ['chg-l', 'chg-r'] }: { panels: Panels | 'tooLarge'; left: string; right: string; fields?: FieldChange[]; legend?: string; ids?: [string, string] } = $props();
</script>

{#if panels === 'tooLarge'}
  <p class="panel read">{W.review.tooLarge}</p>
{:else if panels.left.length > 0 || panels.right.length > 0}
  <div class="two">
    <DiffPanel rows={panels.left} heading={left} id={ids[0]} />
    <DiffPanel rows={panels.right} heading={right} id={ids[1]} />
  </div>
{/if}
{#if fields.length}
  <section class="panel others" aria-labelledby="oth-h">
    <h2 id="oth-h" class="small-head">{W.review.otherChanges}</h2>
    <ul class="rows">
      {#each fields as f (f.field)}
        <li><span class="label">{W.review.fieldNames[f.field] ?? f.field}</span>
          <p class="read"><del><span class="sr-only">{W.review.removed}</span>{said(f, f.before) || W.review.noWords}</del> <ins><span class="sr-only">{W.review.added}</span>{said(f, f.after) || W.review.noWords}</ins></p></li>
      {/each}
    </ul>
  </section>
{/if}
{#if legend}<p class="meta">{legend}</p>{/if}

<style>
  .two { display: grid; gap: var(--space-4); align-items: start; }
  @media (min-width: 700px) { .two { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  li { padding: var(--space-2) 0; }
  del { text-decoration: line-through; text-decoration-thickness: var(--stroke); background: var(--brick-tint); color: var(--brick); border-radius: var(--nudge); }
  ins { text-decoration: underline; text-decoration-thickness: var(--stroke); text-underline-offset: var(--focus-width); font-weight: 600; background: var(--lake-tint); color: var(--lake-on-tint); border-radius: var(--nudge); }
</style>
