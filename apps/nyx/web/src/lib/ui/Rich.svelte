<script lang="ts">
  import type { Block } from '#lib/richtext.ts';
  import { W } from '#lib/words.ts';
  import Inline from './Inline.svelte';
  let { blocks }: { blocks: Block[] } = $props();
</script>

<div class="rich">
  {#each blocks as b, i (i)}
    {#if b.t === 'p'}
      <p><Inline nodes={b.c} /></p>
    {:else if b.t === 'h'}
      {#if b.level === 2}<h2><Inline nodes={b.c} /></h2>{:else}<h3><Inline nodes={b.c} /></h3>{/if}
    {:else if b.t === 'ul'}
      <ul class="dots">{#each b.items as item, j (j)}<li><Inline nodes={item} /></li>{/each}</ul>
    {:else if b.t === 'quote'}
      <blockquote>{#each b.lines as line, j (j)}<p class={j === 0 ? 'said' : 'credit'}><Inline nodes={line} /></p>{/each}</blockquote>
    {:else}
      <p class="cut">{W.textCut}</p>
    {/if}
  {/each}
</div>

<style>
  /* 36 times the size of the page text, measured in that size (not in the size of the box around it) */
  .rich { max-width: min(100%, var(--measure-text)); display: grid; gap: var(--space-4); }
  p, li { font: 400 var(--t-text)/var(--lh-text) var(--font-read); }
  h2, h3 { font: 600 var(--t-inner)/var(--lh-inner) var(--font-read); margin-top: var(--space-3); }
  h3 { font-size: var(--t-text); }
  ul { display: grid; gap: var(--space-1); }
  blockquote { background: var(--sunk); border-radius: var(--corner); padding: var(--space-4) var(--space-5); display: grid; gap: var(--space-1); }
  .said { font-size: var(--t-brief); line-height: var(--lh-brief); }
  .credit { font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text-quiet); }
  .cut { font: 400 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text-quiet); }
</style>
