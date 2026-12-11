<script lang="ts">
  // The chosen page: where it is, a way to open it (its own screen, and the editor there), and the pages it links to and is linked from, each a button that moves the graph to it.
  // Titles are plain text. A linked page that is not drawn (its place is hidden, or the words leave it out) is counted, not listed.
  import type { GraphModel, Shown } from '#lib/graph-logic.ts';
  import { pageHref } from '#lib/links.ts';
  import { W } from '#lib/words.ts';

  let { model, shown, chosen, canBack, onChoose, onClose, onBack }: {
    model: GraphModel; shown: Shown; chosen: number; canBack: boolean; onChoose: (i: number) => void; onClose: () => void; onBack: () => void;
  } = $props();
  const w = W.explore;
  const node = $derived(model.nodes[chosen]!);
  const inShown = $derived(new Set(shown.nodes));
  const title = (i: number): string => W.titleOf(model.nodes[i]!.title);
  const byTitle = (a: number, b: number): number => title(a).localeCompare(title(b)) || a - b;
  const to = $derived([...new Set(model.out[chosen])].sort(byTitle));
  const from = $derived([...new Set(model.inn[chosen])].sort(byTitle));
  const hidden = $derived([...to, ...from].filter((i) => !inShown.has(i)).length);
  const href = $derived(pageHref(node.id));
</script>

<section class="panel box" aria-labelledby="chosen-h">
  <div class="top">
    <h2 id="chosen-h" class="small">{w.panelHeading}</h2>
    <div class="buttons">
      {#if canBack}<button class="btn" type="button" onclick={onBack}>{w.back}</button>{/if}
      <button class="btn" type="button" onclick={onClose}>{w.close}</button>
    </div>
  </div>
  <p class="name"><bdi>{W.titleOf(node.title)}</bdi></p>
  <p class="meta"><bdi>{W.placeLine(node.place.kind, node.place.name, node.place.name)}{node.section ? `, ${node.section}` : ''}</bdi></p>
  {#if href}<a class="btn btn-main open" {href}>{w.openPage}</a>{/if}
  {#if to.length + from.length === 0}
    <p class="meta">{w.noLinks}</p>
  {:else}
    {#each [[w.linksTo, to], [w.linkedFrom, from]] as [label, items] (label)}
      {#if (items as number[]).length}
        <h3 class="label">{label} <span class="meta">{w.links((items as number[]).length)}</span></h3>
        <ul>
          {#each (items as number[]).filter((i) => inShown.has(i)) as i (i)}
            <li><button class="link" type="button" onclick={() => onChoose(i)}><bdi>{title(i)}</bdi></button></li>
          {/each}
        </ul>
      {/if}
    {/each}
    {#if hidden}<p class="meta">{w.moreNotDrawn(hidden)}</p>{/if}
  {/if}
</section>

<style>
  .box { display: grid; gap: var(--space-2); align-content: start; overflow-y: auto; flex: 0 1 auto; min-height: 0; min-width: 0; padding: var(--space-4); }
  .top { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; justify-content: space-between; }
  .buttons { display: flex; gap: var(--space-2); }
  .small { font: 700 var(--t-small-head)/var(--lh-small-head) var(--font-app); }
  .name { font: 700 var(--t-text)/var(--lh-app) var(--font-read); overflow-wrap: anywhere; }
  .open { justify-self: start; }
  ul { display: grid; padding: 0; margin: 0; list-style: none; }
  li { min-width: 0; }
  .link {
    display: inline-flex; align-items: center; width: 100%; min-height: var(--target); padding: 0; background: none; border: 0; color: var(--lake-deep); text-align: left; cursor: pointer;
    font: 400 var(--t-app)/var(--lh-app) var(--font-app); text-decoration: underline; overflow-wrap: anywhere;
  }
  .link:hover { color: var(--text); }
</style>
