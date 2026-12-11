<script lang="ts" generics="T extends { n: number; done?: boolean }">
  // Numbered steps: a list, each with its number in a circle, or a tick in a filled circle once it is done. The words of each are the caller's.
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';

  let { items, item }: { items: T[]; item: Snippet<[T]> } = $props();
</script>

<ol class="steps">
  {#each items as it (it.n)}
    <li>
      <span class="mark" class:done={it.done} aria-hidden="true">{#if it.done}<Icon name="tick" size={18} />{:else}{it.n}{/if}</span>
      <div class="words">{@render item(it)}</div>
    </li>
  {/each}
</ol>

<style>
  .steps { display: grid; gap: var(--space-4); }
  li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--space-3); align-items: start; }
  .mark { display: inline-flex; align-items: center; justify-content: center; width: calc(var(--space-5) + var(--space-1)); height: calc(var(--space-5) + var(--space-1)); border: var(--hairline) solid var(--edge); border-radius: 50%; font: 700 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text); background: var(--surface); }
  .mark.done { background: var(--lake); border-color: var(--lake); color: var(--on-lake); }
  .words { display: grid; gap: var(--space-2); min-width: 0; }
</style>
