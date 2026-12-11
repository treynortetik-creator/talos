<script lang="ts">
  // The graph screen's body: the places (a legend that becomes toggle buttons once the graph is drawn), the drawing with its find box and its panel, the list, and what is said aloud.
  // Scripts and a browser that can draw a graph make the drawing: its own bundle is asked for only then, never in a browser with no WebGL, and the list is always there.
  // The list is the whole way through the graph by keyboard and screen reader; the drawing is a second way in.
  import { onMount, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { buildModel, matchesOf, neighboursOf, placeCounts, sayChosen, sayLoaded, shownGraph, stepLinked } from '#lib/graph-logic.ts';
  import type { GraphListView } from '#lib/graph-list.ts';
  import { pageColors } from '#lib/graph/colors.ts';
  import { loadScene, webglAvailable } from '#lib/graph/load.ts';
  import type { GraphScene } from '#lib/graph/scene-types.ts';
  import { pageHref } from '#lib/links.ts';
  import type { GraphData } from '#lib/server/types-graph.ts';
  import { W } from '#lib/words.ts';
  import GraphList from './GraphList.svelte';
  import GraphPanel from './GraphPanel.svelte';
  import GraphShape from './GraphShape.svelte';

  let { data, view }: { data: GraphData; view: GraphListView } = $props();
  const w = W.explore;
  const model = $derived(buildModel(data));
  const KINDS = ['mine', 'team', 'company'] as const;
  const LABEL = [W.nav.mine, W.nav.team, W.nav.company] as const;

  // 'ssr' is the page as the server made it (and with scripts off); the rest is what this browser did.
  let mode = $state<'ssr' | 'loading' | 'drawn' | 'nowebgl' | 'failed'>('ssr');
  let slow = $state(false);
  let chosen = $state<number | null>(null);
  let trail = $state<number[]>([]);
  let hiddenPlaces = $state<ReadonlySet<number>>(new Set());
  let q = $state('');
  let say = $state('');
  let el: HTMLElement | undefined = $state();
  let scene: GraphScene | null = null;

  const shown = $derived(shownGraph(model, hiddenPlaces, q));
  const matches = $derived(matchesOf(model, q));
  const near = $derived(chosen === null ? new Set<number>() : new Set(neighboursOf(model, chosen)));
  const counts = $derived(placeCounts(model));
  const live = $derived(mode === 'loading' || mode === 'drawn');

  // the drawing follows what is shown, and what is chosen
  $effect(() => {
    scene?.setShown(shown, matches);
  });
  $effect(() => {
    scene?.choose(chosen, near);
  });
  // a page whose place is hidden, or that the words leave out, is no longer the chosen one
  $effect(() => {
    if (chosen !== null && !shown.nodes.includes(chosen)) {
      chosen = null;
      trail = [];
      say = w.say.none;
    }
  });

  function pick(i: number | null, o: { fly?: boolean; keepTrail?: boolean } = {}): void {
    if (i === null) {
      chosen = null;
      trail = [];
      say = w.say.none;
      return;
    }
    if (i === chosen) return;
    if (!o.keepTrail && chosen !== null) trail = [...trail, chosen].slice(-50);
    if (!o.keepTrail && chosen === null) trail = [];
    chosen = i;
    say = sayChosen(model, i);
    if (o.fly) scene?.flyTo(i);
  }
  const back = (): void => {
    const to = trail[trail.length - 1];
    if (to === undefined) return;
    trail = trail.slice(0, -1);
    chosen = to;
    say = sayChosen(model, to);
    scene?.flyTo(to);
  };
  /** A plain tap on a page in the list, with the drawing there, chooses it in the drawing. */
  function chooseFromList(href: string): boolean {
    if (mode !== 'drawn') return false;
    const id = href.split('/').pop();
    const i = model.nodes.findIndex((n) => n.id === id);
    if (i < 0) return false;
    pick(i, { fly: true });
    el?.focus();
    return true;
  }
  function toggle(place: number): void {
    const next = new Set(hiddenPlaces);
    const hide = !next.has(place);
    if (hide) next.add(place);
    else next.delete(place);
    hiddenPlaces = next;
    const n = shownGraph(model, next, q).nodes.length;
    say = hide ? w.say.hidden(LABEL[place]!, n) : w.say.shown(LABEL[place]!, n);
  }
  const onFind = (): void => {
    say = q.trim() ? w.say.matches(shownGraph(model, hiddenPlaces, q).nodes.filter((i) => matchesOf(model, q).has(i)).length) : '';
  };

  function keys(e: KeyboardEvent): void {
    if (mode !== 'drawn' || e.altKey || e.ctrlKey || e.metaKey) return;
    const step = (dir: 1 | -1): void => {
      const r = stepLinked(model, shown, chosen, trail, dir);
      if (r.chosen === chosen) return;
      trail = r.trail;
      chosen = r.chosen;
      say = r.chosen === null ? w.say.none : sayChosen(model, r.chosen);
      if (r.chosen !== null) scene?.flyTo(r.chosen);
    };
    let handled = true;
    if (e.key === 'Escape') {
      // a plain Escape only, and never a held one
      if (e.shiftKey || e.repeat || chosen === null) handled = false;
      else pick(null);
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') step(1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') step(-1);
    else if (e.key === 'Home') {
      const first = [...shown.nodes].sort((a, b) => model.nodes[a]!.title.localeCompare(model.nodes[b]!.title) || a - b)[0];
      if (first === undefined) handled = false;
      else pick(first, { fly: true });
    } else if (e.key === 'Enter') {
      const href = chosen === null ? null : pageHref(model.nodes[chosen]!.id);
      if (href) void goto(href);
      else handled = false;
    } else if (e.key === '+' || e.key === '=') scene?.zoomBy(1.25);
    else if (e.key === '-' || e.key === '_') scene?.zoomBy(0.8);
    else if (e.key === '0') scene?.fit();
    else handled = false;
    if (handled) e.preventDefault();
  }

  let reduced = false;
  let unwatch: (() => void) | null = null;
  async function start(): Promise<void> {
    // no WebGL: nothing is asked for, the list is all there is
    if (!webglAvailable()) {
      mode = 'nowebgl';
      return;
    }
    mode = 'loading';
    say = w.drawing;
    const late = setTimeout(() => {
      slow = true;
      say = w.stillDrawing;
    }, 5000);
    let mount;
    try {
      mount = await loadScene();
    } catch {
      // the bundle did not load: said so, with a way to ask again; the list stays
      mode = 'failed';
      return;
    } finally {
      clearTimeout(late);
    }
    await tick();
    if (!el) return;
    try {
      scene = mount(el, model, {
        colors: () => pageColors(),
        reducedMotion: reduced,
        onChoose: (i) => pick(i),
        onDrawn: () => {
          mode = 'drawn';
          say = sayLoaded(model);
        },
        onLost: () => {
          stop();
          mode = 'nowebgl';
        },
      });
    } catch {
      // a renderer that could not start is a browser that cannot draw it
      stop();
      mode = 'nowebgl';
      return;
    }
    scene.setShown(shown, matches);
    scene.choose(chosen, near);
  }
  function stop(): void {
    scene?.destroy();
    scene = null;
  }

  onMount(() => {
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    reduced = motion.matches;
    // the person changing the setting while the graph is up: draw it again with the new one
    const onMotion = (): void => {
      reduced = motion.matches;
      if (scene) {
        stop();
        mode = 'ssr';
        void start();
      }
    };
    motion.addEventListener('change', onMotion);
    // the theme switches (html[data-theme]): the same scene in the other look's colours
    const look = new MutationObserver(() => scene?.recolor());
    look.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    unwatch = () => {
      motion.removeEventListener('change', onMotion);
      look.disconnect();
    };
    void start();
    return () => {
      unwatch?.();
      stop();
    };
  });
</script>

<noscript><p class="note note-blue">{w.noScript}</p></noscript>

<section class="places" aria-labelledby="places-h">
  <h2 id="places-h" class="small">{w.placesHeading}</h2>
  {#if mode === 'drawn'}
    <ul class="legend">
      {#each KINDS as kind, k (kind)}
        {#if counts[k]}
          <li>
            <button type="button" class="toggle" aria-pressed={!hiddenPlaces.has(k)} onclick={() => toggle(k)}>
              <GraphShape {kind} /> <span>{LABEL[k]}</span> <span class="meta">{W.explore.pages(counts[k]!)}</span>
            </button>
          </li>
        {/if}
      {/each}
    </ul>
  {:else}
    <ul class="legend">
      {#each view.legend as l (l.kind)}
        <li class="static"><GraphShape kind={l.kind} /> <span>{l.label}</span> <span class="meta">{l.total}</span></li>
      {/each}
    </ul>
  {/if}
</section>

{#if mode === 'nowebgl'}<p class="note note-blue" role="note">{w.noWebgl}</p>{/if}
{#if mode === 'failed'}
  <p class="note note-blue" role="note">{w.graphFailed} <a href="/explore/graph" data-sveltekit-reload>{w.retry}</a></p>
{/if}

<div class="stagewrap" hidden={!live}>
  <form class="find" role="search" onsubmit={(e) => e.preventDefault()}>
    <label for="graph-find" class="label">{w.findLabel}</label>
    <input id="graph-find" type="search" class="input" bind:value={q} oninput={onFind} autocomplete="off" enterkeyhint="search" />
    {#if q.trim() && mode === 'drawn' && !shown.nodes.some((i) => matches.has(i))}<p class="meta" role="note">{w.noFind}</p>{/if}
  </form>
  <p class="meta help">{w.keyHelp}</p>
  <div class="stage">
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div id="graph" class="canvas" role="group" aria-label={w.canvasLabel} tabindex="0" data-state={mode} data-pages={model.nodes.length} data-shown={shown.nodes.length} bind:this={el} onkeydown={keys}></div>
    {#if live && mode === 'loading'}<p class="drawing meta">{slow ? w.stillDrawing : w.drawing}</p>{/if}
    {#if chosen !== null && mode === 'drawn'}
      <div class="sheet">
        <GraphPanel {model} {shown} {chosen} canBack={trail.length > 0} onChoose={(i) => pick(i, { fly: true })} onClose={() => pick(null)} onBack={back} />
      </div>
    {/if}
  </div>
</div>

<details class="listwrap" open={!live || mode !== 'drawn'}>
  <summary><h2 class="section">{w.listHeading}</h2></summary>
  <GraphList {view} choose={chooseFromList} heading={false} />
</details>

<div class="sr-only" aria-live="polite" aria-atomic="true">{say}</div>

<style>
  .small { font: 700 var(--t-small-head)/var(--lh-small-head) var(--font-app); }
  .places { display: grid; gap: var(--space-1); }
  .legend { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); padding: 0; margin: 0; list-style: none; }
  .legend .static { display: inline-flex; align-items: center; gap: var(--space-2); min-height: var(--target); }
  .toggle {
    display: inline-flex; align-items: center; gap: var(--space-2); min-height: var(--target); padding: 0 var(--space-3); color: var(--text); background: var(--surface);
    border: var(--hairline) solid var(--edge); border-radius: var(--corner); cursor: pointer; font: 400 var(--t-app)/var(--lh-app) var(--font-app);
  }
  .toggle[aria-pressed='false'] { color: var(--text-quiet); text-decoration: line-through; background: var(--sunk); }
  .stagewrap { display: grid; gap: var(--space-2); min-width: 0; }
  .stagewrap[hidden] { display: none; }
  .find { display: grid; gap: var(--space-1); max-width: var(--form-max); }
  .input {
    width: 100%; min-width: 0; min-height: var(--field); padding: var(--space-3) var(--space-4); font: 400 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text);
    background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .help { margin: 0; }
  .stage { position: relative; height: clamp(22rem, 72dvh, 56rem); min-width: 0; overflow: hidden; border: var(--hairline) solid var(--line); border-radius: var(--corner); background: var(--bg); }
  .canvas { position: absolute; inset: 0; touch-action: none; outline-offset: calc(var(--focus-gap) * -1); }
  .canvas:focus-visible { outline: var(--focus-width) solid var(--lake); }
  .drawing { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; pointer-events: none; }
  .sheet { position: absolute; z-index: 2; top: var(--space-2); right: var(--space-2); bottom: var(--space-2); width: min(var(--graph-panel), calc(100% - var(--space-4))); display: flex; flex-direction: column; justify-content: flex-start; pointer-events: none; }
  .sheet > :global(*) { pointer-events: auto; }
  .listwrap { min-width: 0; }
  summary { cursor: pointer; display: flex; align-items: center; min-height: var(--target); }
  summary h2 { display: inline; }
  @media (max-width: 699.98px) {
    /* a phone: the chosen page is a sheet along the bottom, half the height at most */
    .stage { height: clamp(20rem, 66dvh, 44rem); }
    .sheet { top: auto; left: var(--space-2); right: var(--space-2); width: auto; max-height: 55%; justify-content: flex-end; }
  }
</style>
