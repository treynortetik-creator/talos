<script lang="ts">
  // The list that carries every page and link of the graph: by place, then section, each page a link to its own screen, with a fold-out of the pages it links to and the pages
  // that link to it. It is plain HTML (no script needed) and is the whole keyboard and screen-reader way through the graph. Titles are plain text: set as text, never as markup.
  import { W } from '#lib/words.ts';
  import PlaceMark from './PlaceMark.svelte';

  type View = import('#lib/graph-list.ts').GraphListView;
  let { view, choose = null, heading = true }: { view: View; choose?: ((href: string) => boolean) | null; heading?: boolean } = $props();
  const w = W.explore;
  // With the graph drawn, choosing a page in the list chooses it in the graph (a plain tap or Enter); any other way to follow the link (a new tab) still opens the page.
  function pick(e: MouseEvent, href: string): void {
    if (!choose || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (choose(href)) e.preventDefault();
  }
</script>

{#snippet pageLink(href: string | null, title: string, cls: string)}
  {#if href}
    <a {href} class={cls} onclick={(e) => pick(e, href)}><bdi>{title}</bdi></a>
  {:else}
    <span class={cls}><bdi>{title}</bdi></span>
  {/if}
{/snippet}

<section class="list" aria-label={w.listHeading}>
  {#if heading}<h2 class="section">{w.listHeading}</h2>{/if}
  {#each view.groups as g (g.key)}
    <div class="place">
      <h3 class="small"><PlaceMark kind={g.kind} size={20} /> <span><bdi>{g.heading}</bdi></span> <span class="meta count">{g.total}</span></h3>
      {#each g.sections as s (s.key)}
        <h4 class="label"><bdi>{s.name}</bdi></h4>
        <ul class="pages">
          {#each s.pages as p (p.key)}
            <li>
              {@render pageLink(p.href, p.title, 'page-link')}
              {#if p.count}
                <details>
                  <summary>{p.count}</summary>
                  {#if p.linksTo.length}
                    <h5 class="meta">{w.linksTo}</h5>
                    <ul>{#each p.linksTo as l, i (i)}<li>{@render pageLink(l.href, l.title, 'sub-link')}</li>{/each}</ul>
                  {/if}
                  {#if p.linkedFrom.length}
                    <h5 class="meta">{w.linkedFrom}</h5>
                    <ul>{#each p.linkedFrom as l, i (i)}<li>{@render pageLink(l.href, l.title, 'sub-link')}</li>{/each}</ul>
                  {/if}
                </details>
              {/if}
            </li>
          {/each}
        </ul>
      {/each}
    </div>
  {/each}
</section>

<style>
  .list { display: grid; gap: var(--space-4); min-width: 0; }
  .place { display: grid; gap: var(--space-2); min-width: 0; }
  h3 { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  h3 .count { font-weight: 400; }
  .pages { display: grid; gap: 0; padding: 0; margin: 0; list-style: none; }
  .pages > li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-1) var(--space-4); padding: var(--space-1) 0; border-bottom: var(--hairline) solid var(--line); min-width: 0; overflow-wrap: anywhere; }
  .pages > li > .page-link { display: inline-flex; align-items: center; min-height: var(--target); flex: 1 1 12rem; min-width: 0; }
  details { flex: 0 0 auto; max-width: 100%; }
  summary { display: inline-flex; align-items: center; min-height: var(--target); cursor: pointer; color: var(--text-quiet); font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); }
  details[open] { flex: 1 1 100%; padding-bottom: var(--space-2); }
  details ul { margin: 0; padding: 0 0 0 var(--space-4); list-style: none; }
  details li { min-height: var(--target); display: flex; align-items: center; overflow-wrap: anywhere; }
  h5 { margin: var(--space-2) 0 0; }
</style>
