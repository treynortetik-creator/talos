<script lang="ts">
  // The Explore tree: each place (Mine, My team, Company) as a heading with its sections under it, each page a link to its own screen. Everything is a link or a plain
  // form, so it works with scripts off. Titles and one lines are the pages' own words: set as text, never as markup.
  import { untrack } from 'svelte';
  import { W } from '#lib/words.ts';
  import PlaceMark from './PlaceMark.svelte';
  import Ref from './Ref.svelte';

  type View = import('#lib/explore.ts').ExploreView;
  let { view, q, graphHref = null }: { view: View; q: string; graphHref?: string | null } = $props();
  const w = W.explore;
  // The words in the box follow the address (a filter, or Back, changes them); typing changes them until the form is sent.
  let typed = $state(untrack(() => q));
  $effect(() => {
    typed = q;
  });
</script>

<div class="tree">
  <header class="head">
    <h1 class="title">{w.name}</h1>
    <p class="meta">{w.intro}</p>
  </header>

  {#if view.back}
    <a class="back" href={view.back}>{W.team.allSections}</a>
  {:else}
    <form class="find" method="GET" action="/explore" role="search">
      <label for="explore-q" class="label">{w.filterLabel}</label>
      <div class="row">
        <input id="explore-q" name="q" type="search" class="input" bind:value={typed} autocomplete="off" enterkeyhint="search" />
        <button class="btn" type="submit">{w.filterButton}</button>
      </div>
    </form>
    {#if view.clear}<a class="back" href={view.clear}>{w.clearFilter}</a>{/if}
    {#if graphHref}<a class="back" href={graphHref}>{w.seeGraph}</a>{/if}
  {/if}

  {#each view.places as p (p.key)}
    <section class="place" aria-labelledby={`place-${p.key}`}>
      <h2 id={`place-${p.key}`} class="section"><PlaceMark kind={p.key} size={22} /> <span><bdi>{p.heading}</bdi></span> <span class="meta count">{p.total}</span></h2>
      {#if p.state === 'empty'}
        <p class="read">{w.emptyPlace}</p>
      {:else if p.state === 'none'}
        <p class="read"><bdi>{w.noMatch(view.q)}</bdi></p>
      {:else}
        {#each p.sections as s (s.key)}
          <div class="group">
            <h3 id={`sec-${p.key}-${s.key}`} class="small"><bdi>{s.name}</bdi> <span class="meta count">{s.count}</span></h3>
            <ul class="rows panel">
              {#each s.rows as r (r.key)}
                <li class="rowitem">
                  <Ref href={r.href} class="row-link"><bdi>{r.title}</bdi></Ref>
                  {#if r.oneLine}<span class="one"><bdi>{r.oneLine}</bdi></span>{/if}
                  {#if r.owner || r.review}
                    <span class="facts meta">
                      {#if r.owner}<span><span class="sr-only">{W.team.ownerLabel}{' '}</span><bdi>{r.owner}</bdi></span>{/if}
                      {#if r.review}<span class="chip" class:chip-amber={r.review.tone === 'amber'}>{r.review.text}</span>{/if}
                    </span>
                  {/if}
                </li>
              {/each}
            </ul>
            {#if s.seeAll}<a class="btn see-all" href={s.seeAll.href} aria-describedby={`sec-${p.key}-${s.key}`}>{s.seeAll.label}</a>{/if}
          </div>
        {/each}
        {#if p.capped}<p class="meta">{W.moreNotShown}</p>{/if}
        {#if p.more}<p class="more"><a class="btn" href={p.more.href}>{p.more.label}</a></p>{/if}
      {/if}
    </section>
  {/each}
</div>

<style>
  .tree { max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .head { display: grid; gap: var(--space-2); }
  .find { display: grid; gap: var(--space-2); }
  .row { display: flex; gap: var(--space-3); }
  .input {
    flex: 1 1 auto; width: 100%; min-width: 0; min-height: var(--field); padding: var(--space-3) var(--space-4); font: 400 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text);
    background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .back { display: inline-flex; align-items: center; min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); }
  .place { display: grid; gap: var(--space-3); margin-top: var(--space-4); }
  h2 { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
  h2 .count, h3 .count { font-weight: 400; }
  .small { font: 700 var(--t-small-head)/var(--lh-small-head) var(--font-app); }
  .group { display: grid; gap: var(--space-2); }
  .rows { display: grid; padding: var(--space-1) var(--panel-pad); list-style: none; margin: 0; }
  .rowitem { display: grid; gap: var(--space-1); padding: var(--space-3) 0; border-bottom: var(--hairline) solid var(--line); min-width: 0; overflow-wrap: anywhere; }
  .rowitem:last-child { border-bottom: 0; }
  .rowitem :global(.row-link) { display: inline-block; min-height: var(--target); display: inline-flex; align-items: center; justify-self: start; }
  .one { font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text-quiet); }
  .facts { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); align-items: center; }
  .see-all { justify-self: start; }
  @media (max-width: 699.98px) {
    .rows { padding: var(--space-1) var(--space-4); }
    .see-all { width: 100%; }
    .row { flex-direction: column; }
  }
</style>
