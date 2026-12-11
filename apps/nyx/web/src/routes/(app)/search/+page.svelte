<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { QUERY_MAX, canStart, searchHref } from '#lib/search.ts';
  import type { Place } from '#lib/server/types.ts';
  import { W } from '#lib/words.ts';
  import PlaceMark from '#lib/ui/PlaceMark.svelte';
  import Ref from '#lib/ui/Ref.svelte';

  let { data, form } = $props();
  const w = W.search;

  // The words in the box follow the address (a filter, or Back, changes them); typing changes them until the form is sent.
  let typed = $state(untrack(() => data.q));
  $effect(() => {
    typed = data.q;
  });
  const fieldError = $derived(data.screen === 'invalid' ? (data.fieldError === 'too_long' ? W.edit.errors.too_long(QUERY_MAX) : W.edit.errors.other) : '');
  const view = $derived(data.screen === 'results' ? data.view : null);
  const filters: { place: Place | null; label: string }[] = [
    { place: null, label: w.filters.all },
    { place: 'mine', label: w.filters.mine },
    { place: 'team', label: w.filters.team },
    { place: 'company', label: w.filters.company },
  ];
  // What a screen reader is told after a search made inside the app: the count (or that there is none). The region is always here, so it is the same
  // element before and after; it is emptied and filled again so the same words twice are still said.
  let said = $state('');
  const news = $derived(view ? (view.hits.length ? w.pages(view.total) : w.noneTitle(data.place ? W.placeName(data.place) : w.everywhere)) : '');
  $effect(() => {
    const text = news;
    said = '';
    const t = setTimeout(() => (said = text), 50);
    return () => clearTimeout(t);
  });
  let busy = $state(false);
  const offerStart = $derived(canStart(data.q));
  const where = $derived(data.place ? W.placeName(data.place) : w.everywhere);
  // The words go with the post in the address too, so a refusal draws the same results again
  const startAction = $derived(`?/start&q=${encodeURIComponent(data.q)}${data.place ? `&place=${data.place}` : ''}`);
  const startNote = $derived(form?.screen === 'startInvalid' ? form.message : form?.screen === 'startFailed' ? w.startFailed : '');

  // One page is made from one press: a second press while the first is on its way does nothing (and the button says so).
  const submit: SubmitFunction = ({ cancel }) => {
    if (busy) return cancel();
    busy = true;
    return async ({ result, update }) => {
      await update({ reset: false });
      if (result.type !== 'redirect') busy = false;
      if (result.type === 'failure') {
        await tick();
        document.getElementById('start-note')?.focus();
      }
    };
  };
</script>

<svelte:head><title>{W.titles.search}{W.titleSuffix}</title></svelte:head>

<div class="search">
  <h1 class="title">{W.titles.search}</h1>
  <div class="sr-only" aria-live="polite" aria-atomic="true">{said}</div>

  <form class="find" method="GET" action="/search" role="search">
    <label for="q" class="label">{w.field}</label>
    <input id="q" name="q" type="search" class="input" bind:value={typed} autocomplete="off" enterkeyhint="search" aria-invalid={fieldError ? 'true' : undefined} aria-describedby={fieldError ? 'q-note' : undefined} />
    {#if fieldError}<p id="q-note" class="note-line wrong">{fieldError}</p>{/if}
    {#if data.place}<input type="hidden" name="place" value={data.place} />{/if}
  </form>

  {#if view}
    <div class="filters" role="group" aria-label={w.filtersName}>
      {#each filters as f (f.label)}
        {@const on = data.place === f.place}
        <a class="filter" class:on aria-current={on ? 'true' : undefined} href={searchHref(data.q, f.place)}>{f.label}</a>
      {/each}
    </div>

    {#if view.hits.length}
      <p class="count meta">{w.pages(view.total)}</p>
      {#if view.range}<p class="range meta">{view.range}</p>{/if}
      <ul class="results">
        {#each view.hits as h (h.key)}
          <li>
            <p class="where label"><PlaceMark kind={h.placeKind} size={18} /><span>{h.placeLabel}</span></p>
            <h2 class="rtitle"><Ref href={h.href}><bdi>{h.title}</bdi></Ref></h2>
            <p class="said">{#each h.parts as s, i (i)}{#if s.bold}<strong>{s.text}</strong>{:else}{s.text}{/if}{/each}</p>
            {#if h.checked}<p class="meta">{h.checked}</p>{/if}
            {#if h.chips.length}<p class="chips">{#each h.chips as c (c.text)}<span class="chip chip-amber">{c.text}</span>{/each}</p>{/if}
          </li>
        {/each}
      </ul>
      {#if view.more}<p class="more"><a class="btn" href={view.more.href}>{view.more.label}</a></p>{/if}
    {:else}
      <section class="panel none" aria-labelledby="none-h">
        <h2 id="none-h" class="section">{w.noneTitle(where)}</h2>
        <p class="read"><bdi>{w.noneBody(data.q)}</bdi></p>
        <div class="actions">
          {#if data.place}<a class="btn btn-main" href={searchHref(data.q, null)}>{w.lookEverywhere}</a>{/if}
          {#if offerStart}<form method="POST" action={startAction} use:enhance={submit}>
            <input type="hidden" name="q" value={data.q} />
            <button type="submit" class="btn" class:btn-main={!data.place} disabled={busy} aria-busy={busy ? 'true' : undefined}>{w.startPage}</button>
          </form>{/if}
        </div>
        {#if startNote}<p id="start-note" class="note-line wrong" role="alert" tabindex="-1">{startNote}</p>{/if}
      </section>
    {/if}
  {/if}
</div>

<style>
  .search { max-width: var(--form-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .find { display: grid; gap: var(--space-2); }
  .input {
    width: 100%; min-width: 0; min-height: var(--field-search); padding: var(--space-3) var(--space-4); font: 400 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text);
    background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .input[aria-invalid='true'] { border-color: var(--brick); border-width: var(--stroke); }
  .note-line { font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text-quiet); }
  .note-line.wrong { font-weight: 700; color: var(--brick); }
  #start-note:focus { outline: none; }
  #start-note:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }

  .filters { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  .filter {
    display: inline-flex; align-items: center; gap: var(--space-2); min-height: var(--target); padding: 0 var(--space-4); text-decoration: none; color: var(--text);
    font: 400 var(--t-button)/var(--lh-button) var(--font-app); background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .filter:hover { background: var(--sunk); color: var(--text); }
  .filter.on { background: var(--lake-tint); color: var(--lake-deep); border-color: var(--lake); border-width: var(--stroke); font-weight: 700; }

  .count { margin-top: var(--space-2); }
  .results > li { padding: var(--space-4) 0; display: grid; gap: var(--space-2); justify-items: start; }
  .results > li + li { border-top: var(--hairline) solid var(--line); }
  .results > li:first-child { padding-top: 0; }
  .where { display: flex; align-items: center; gap: var(--space-2); }
  .rtitle { font: 700 var(--t-section)/var(--lh-section) var(--font-app); }
  .rtitle :global(a) { text-decoration: none; }
  .rtitle :global(a:hover) { text-decoration: underline; }
  .said { font: 400 var(--t-text)/var(--lh-text) var(--font-read); max-width: min(100%, var(--measure-text)); }
  .said strong { font-weight: 700; }
  .chips { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .more { margin-top: var(--space-2); }

  .none { display: grid; gap: var(--space-3); justify-items: start; }
  .none .read { max-width: min(100%, var(--measure-text)); }
  .none .actions { justify-self: stretch; }
  @media (max-width: 699.98px) { .none .actions, .none form { display: grid; width: 100%; } .none .btn { width: 100%; } }
</style>
