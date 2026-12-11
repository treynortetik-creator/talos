<script lang="ts">
  // The files held back because they look like a password or key: where, in words (never a value or a line's text), and [Bring in with these lines blanked].
  import { onMount } from 'svelte';
  import { enhance } from '$app/forms';
  import { heldItem } from '#lib/import.ts';
  import type { ImportItem } from '#lib/server/types-import.ts';
  import { W } from '#lib/words.ts';

  let { items, more, form }: { items: ImportItem[]; more: number; form: { screen?: string; n?: number; paths?: string[] } | null } = $props();
  const w = W.import.held;
  const views = $derived(items.map((i) => ({ item: i, ...heldItem(i) })));
  const boxes = $derived(views.filter((v) => v.releasable));
  let mounted = $state(false);
  let ticked = $state<string[]>([]);
  onMount(() => (mounted = true));
  const all = $derived(boxes.length > 0 && boxes.every((b) => ticked.includes(b.item.path)));
  function toggleAll(on: boolean): void {
    ticked = on ? boxes.map((b) => b.item.path) : [];
  }
  // what was ticked is kept only for the files that are still held back
  $effect(() => {
    const here = new Set(boxes.map((b) => b.item.path));
    if (ticked.some((p) => !here.has(p))) ticked = ticked.filter((p) => here.has(p));
  });
</script>

<section class="panel held" aria-labelledby="held-h">
  <h2 id="held-h" class="section">{w.title}</h2>
  <p class="read">{w.intro}</p>
  {#if boxes.length}<p class="meta">{w.blankNote}</p>{/if}

  {#if form?.screen === 'noneChosen'}
    <div class="note note-brick" role="alert"><p>{w.noneChosen}</p></div>
  {:else if form?.screen === 'cannot'}
    <div class="note note-brick" role="alert">
      <p>{w.cannot}</p>
      {#if form.paths?.length}<ul class="plain">{#each form.paths as p (p)}<li>{p}</li>{/each}</ul>{/if}
    </div>
  {:else if form?.screen === 'releaseFailed'}
    <div class="note note-brick" role="alert"><p>{w.failed}</p></div>
  {/if}

  <form method="POST" action="?/release" use:enhance={() => async ({ update }) => update({ reset: false })}>
    {#if mounted && boxes.length > 1}
      <label class="choice all"><input type="checkbox" checked={all} onchange={(e) => toggleAll(e.currentTarget.checked)} /><span>{w.selectAll}</span></label>
    {/if}
    <ul class="rows">
      {#each views as v (v.item.path)}
        <li>
          {#if v.releasable}
            <label class="choice"><input type="checkbox" name="path" value={v.item.path} bind:group={ticked} aria-label={w.pick(v.item.path, v.blanks)} /><span class="path">{v.item.path}</span></label>
          {:else}
            <p class="path">{v.item.path}</p>
          {/if}
          <div class="spots">
            {#each v.spots as s, i (i)}<p class="meta">{s}</p>{/each}
          </div>
          {#if v.note}<p class="meta fixit">{v.note}</p>{/if}
        </li>
      {/each}
    </ul>
    {#if more > 0}<p class="meta">{w.more(more)}</p>{/if}
    {#if boxes.length}<div class="go"><button type="submit" class="btn">{w.bring}</button></div>{/if}
  </form>
</section>

<style>
  .held { display: grid; gap: var(--space-3); }
  .rows { display: grid; }
  .rows > li { display: grid; gap: var(--space-1); padding: var(--space-3) 0; }
  .choice { display: flex; align-items: flex-start; gap: var(--space-3); min-height: var(--target); padding-block: var(--space-2); }
  .choice input { flex: none; width: var(--space-5); height: var(--space-5); margin: 0; accent-color: var(--lake); }
  .all { border-bottom: var(--hairline) solid var(--line); }
  .path { font-weight: 700; min-width: 0; }
  .spots { display: grid; gap: var(--space-1); padding-left: calc(var(--space-5) + var(--space-3)); }
  .fixit { padding-left: calc(var(--space-5) + var(--space-3)); }
  .plain { margin-top: var(--space-2); }
  .go { margin-top: var(--space-2); }
  @media (max-width: 699.98px) { .go .btn { width: 100%; } }
</style>
