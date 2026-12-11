<script lang="ts">
  // Reviews (boards Reviews*): what the person decides, their own, what was decided, and the pages to check again. The empty queue is "Nothing is waiting on you".
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { tick } from 'svelte';
  import { dayOf, formatDay } from '#lib/dates.ts';
  import { boardRow, type Tab } from '#lib/reviewsview.ts';
  import type { ExpiredPage, ProposalList } from '#lib/server/types-reviews.ts';
  import { pageHref } from '#lib/links.ts';
  import { W } from '#lib/words.ts';
  import Ref from './Ref.svelte';

  type Form = { screen?: string; id?: string; token?: string | null } | null | undefined;
  let { data, form, zone, team }: { data: { tab: Tab; list: ProposalList; pages: (ExpiredPage & { token: string })[]; done: boolean; now: string }; form: Form; zone: string; team: string } = $props();
  const w = W.board;
  const today = $derived(dayOf(data.now, zone));
  const rows = $derived(data.list.items.map((r) => boardRow(r, data.tab, zone, today)));
  const counts = $derived(data.list.counts);
  const filters = $derived([
    { key: 'foryou' as const, label: w.forYou(counts.waiting), href: '/reviews' },
    { key: 'yours' as const, label: w.yours(counts.mine), href: '/reviews?show=yours' },
    { key: 'decided' as const, label: w.decided, href: '/reviews?show=decided' },
  ]);
  const empty = $derived(data.tab === 'foryou' ? w.nothing : data.tab === 'yours' ? w.nothingYours : w.nothingDecided);
  let busy = $state(false);
  let lost = $state(false);
  // one press is one send: a second press while the first is on its way does nothing
  const submit: SubmitFunction = ({ cancel }) => {
    if (busy) return cancel();
    busy = true;
    lost = false;
    return async ({ result, update }) => {
      busy = false;
      // the browser lost the answer: the page may have been checked, and nothing is said to be unsent
      if (result.type === 'error') {
        lost = true;
        return;
      }
      await update({ reset: false, invalidateAll: true });
      await tick();
    };
  };
  const say = (screen: string | undefined): string =>
    screen === 'moved' ? w.checkedMoved : screen === 'failed' ? w.checkedFailed : screen === 'unsure' ? w.checkedMaybe : screen === 'refused' || screen === 'gone' ? w.checkedRefused : '';
</script>

<svelte:head><title>{W.titles.reviews}{W.titleSuffix}</title></svelte:head>

<div class="board">
  <header class="head">
    <h1 class="title">{W.titles.reviews}</h1>
    <p class="meta">{w.intro(team)}</p>
  </header>

  <div class="filters" role="group" aria-label={w.filtersName}>
    {#each filters as f (f.key)}
      <a class="filter" class:on={data.tab === f.key} aria-current={data.tab === f.key ? 'true' : undefined} href={f.href}>{f.label}</a>
    {/each}
  </div>

  {#if lost}<p class="note note-brick" role="status">{w.checkedMaybe}</p>{/if}
  {#if data.done}<p class="note note-blue" role="status">{w.checkedDone}</p>{/if}

  {#if rows.length}
    <section class="panel list" aria-label={w.filtersName}>
      <ul class="rows">
        {#each rows as r (r.id)}
          <li>
            <div class="text">
              <h2 class="small-head">{r.title}</h2>
              <p class="read what"><bdi>{r.what}</bdi></p>
              <p class="meta">{r.line}{#if r.waiting} <span class="chip chip-pending">{r.waiting}</span>{/if}{#if r.chip} <span class="chip" class:chip-lake={r.chip.tone === 'lake'} class:chip-amber={r.chip.tone === 'amber'} class:chip-brick={r.chip.tone === 'brick'}>{r.chip.text}</span>{/if}</p>
            </div>
            <a class="btn" class:btn-main={r === rows[0]} href={r.href} aria-label={`${w.open}: ${r.title}`}>{w.open}</a>
          </li>
        {/each}
      </ul>
      {#if data.list.nextCursor}<p class="meta">{w.more}</p>{/if}
    </section>
  {:else}
    <p class="panel read empty">{empty}</p>
  {/if}

  {#if data.tab === 'foryou' && data.pages.length}
    <section class="check" aria-labelledby="check-h">
      <h2 id="check-h" class="section">{w.checkTitle}</h2>
      <ul class="panel rows">
        {#each data.pages as p (p.id)}
          <li>
            <form method="POST" action="?/checked" use:enhance={submit}>
              <input type="hidden" name="page_id" value={p.id} />
              <input type="hidden" name="version" value={p.version} />
              <input type="hidden" name="token" value={form?.id === p.id && form.token ? form.token : p.token} />
              <div class="text">
                <h3 class="small-head">{p.title}</h3>
                <p class="meta">{w.checkLine(W.placeName(p.place.kind), p.reviewBy ? formatDay(p.reviewBy) : '')}</p>
                {#if form?.id === p.id && say(form.screen)}<p class="said" role="status">{say(form.screen)}</p>{/if}
              </div>
              <div class="actions">
                <button type="submit" class="btn" disabled={busy} aria-busy={busy ? 'true' : undefined} aria-label={`${w.stillRight}: ${p.title}`}>{w.stillRight}</button>
                <Ref href={pageHref(p.id)} class="btn"><span aria-hidden="true">{w.openPage}</span><span class="sr-only">{w.openPage}: {p.title}</span></Ref>
              </div>
            </form>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

<style>
  .board { max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .head { display: grid; gap: var(--space-2); }
  .filters { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  .filter {
    display: inline-flex; align-items: center; min-height: var(--target); padding: 0 var(--space-4); text-decoration: none; color: var(--text);
    font: 400 var(--t-button)/var(--lh-button) var(--font-app); background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .filter:hover { background: var(--sunk); color: var(--text); }
  .filter.on { background: var(--lake-tint); color: var(--lake-deep); border-color: var(--lake); border-width: var(--stroke); font-weight: 700; }
  .list, .check ul { padding: var(--space-2) var(--panel-pad); }
  li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3) var(--space-4); padding: var(--space-4) 0; }
  .check li form { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3) var(--space-4); width: 100%; }
  .check { display: grid; gap: var(--space-3); margin-top: var(--space-2); }
  .text { display: grid; gap: var(--space-1); min-width: 0; flex: 1 1 16rem; }
  .what { overflow-wrap: anywhere; }
  .said { font: 700 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--brick); }
  .empty { color: var(--text-quiet); }
  @media (max-width: 699.98px) { li .btn, .check .actions, .check .actions :global(.btn) { width: 100%; } .list, .check ul { padding: var(--space-2) var(--space-4); } }
</style>
