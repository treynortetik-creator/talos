<script lang="ts">
  // History (boards PageHistory*, TeamHistory*): every version of a page, newest first; one chosen older version next to the page now; and Bring this version back.
  import { tick } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import { dayOf, formatDayShort, formatTime } from '#lib/dates.ts';
  import { dayWords, historyHref, nextLink, rows as rowsOf } from '#lib/history.ts';
  import { W } from '#lib/words.ts';
  import HistoryCompare from '#lib/ui/history/HistoryCompare.svelte';
  import HistoryNotes from '#lib/ui/history/HistoryNotes.svelte';
  import HistoryRows from '#lib/ui/history/HistoryRows.svelte';
  import Icon from '#lib/ui/Icon.svelte';
  import { createSender } from '#lib/ui/sender.svelte.ts';

  let { data, form } = $props();
  const w = W.history;
  const zone = $derived(data.shell.zone);
  const today = $derived(dayOf(data.now, zone));
  const p = $derived(data.page);
  const mine = $derived(p.place === 'mine');
  const backHref = $derived(`/page/${p.id}`);
  const chosen = $derived(data.view?.version.version ?? null);
  const list = $derived(rowsOf(data.list.items, data.list.currentVersion, chosen, { zone, today, mine, pageId: p.id, cursor: data.cursor, from: data.from }));
  const next = $derived(nextLink(data.list.items, data.list.nextCursor, { total: data.list.total, from: data.from, pageId: p.id, v: chosen }));
  // After the form's own address: exactly where the person is (the part of the list, the version, the question), so an answer is drawn in the same place, also with
  // scripts off, and an answer that stays on the screen does not move the address (a move would end an answer of 401 or 403 by leaving, as the router does for those).
  const query = $derived(page.url.search ? `&${page.url.search.slice(1)}` : '');
  const sender = createSender({
    // (not `refresh`: a signed-out answer keeps its words on screen; the list and the comparison are made again where what they say may have changed, below)
    refresh: false,
    sent: (path) => path === `/page/${p.id}/history`,
    onSent: () => {},
    focus: (d) => focusFor((d as { screen?: string } | undefined)?.screen),
  });
  const screen = $derived(sender.netFailed ? 'unsure' : (form?.screen ?? 'none'));
  const heads = $derived<[string, string]>(data.view ? [`${dayWords(data.view.version.at, zone, today)}, ${formatTime(data.view.version.at, zone)}`, w.pageNow] : ['', '']);

  async function focusFor(s: string | undefined): Promise<void> {
    // the page moved, or the answer may have been lost on its way: the list and the comparison are what the core has now
    if (s === 'moved' || s === 'unsure') await invalidateAll();
    await tick();
    const id = s === 'moved' ? 'moved-h' : s === 'failed' || s === 'problem' ? 'failed-h' : s === 'unsure' ? 'unsure-h' : s === 'refused' || s === 'invalid' || s === 'same' ? 'refused-h' : s === 'signedout' ? 'signedout-h' : null;
    if (id) document.getElementById(id)?.focus();
  }
  // After a send that ended in a redirect to this same screen, the router does not leave the focus on the note (a tick is too early: it settles the focus after that), so the
  // note takes it a moment later. (With scripts off a new page has `autofocus`.)
  let doneNote = $state<HTMLElement | undefined>();
  $effect(() => {
    const el = doneNote;
    if (!el) return;
    const tries = [0, 60].map((ms) => setTimeout(() => { if (document.activeElement !== el) el.focus(); }, ms));
    return () => tries.forEach(clearTimeout);
  });
  const doneDay = $derived(data.done ? formatDayShort(data.done.day, today) : '');
</script>

<svelte:head><title>{w.title}{W.titleSuffix}</title></svelte:head>

<article class="history">
  <a class="back" href={backHref}><Icon name="back" size={20} /><bdi>{p.title}</bdi></a>
  <header class="head">
    <h1 class="title">{w.title}</h1>
    <p class="line">{w.intro}</p>
  </header>

  {#if data.done}
    <section class="note note-blue" aria-labelledby="done-h" role="status">
      <!-- svelte-ignore a11y_autofocus -->
      <strong id="done-h" tabindex="-1" autofocus bind:this={doneNote}>{w.doneTitle(doneDay)}</strong>
      <p>{w.doneBody}</p>
      <a class="btn" href={backHref}>{w.openPage}</a>
    </section>
  {/if}
  <HistoryNotes {screen} {form} {sender} retryAction={`?/bring${query}`} />

  <div class="cols" class:two={data.view !== null}>
    <HistoryRows rows={list} {next} newest={data.cursor ? historyHref(p.id, { v: chosen }) : null} />
    {#if data.view}
      <HistoryCompare view={data.view} pageId={p.id} mode={data.mode} confirm={data.confirm && screen === 'none'} base={data.list.currentVersion} token={form?.token ?? data.token} cursor={data.cursor} from={data.from} {heads} sentence={dayWords(data.view.version.at, zone, today)} {sender} {query} />
    {/if}
  </div>
</article>

<style>
  .history { container-type: inline-size; max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); text-decoration: none; margin-top: calc(var(--space-2) * -1); }
  .head { display: grid; gap: var(--space-2); }
  .note { display: grid; gap: var(--space-2); justify-items: start; }
  .note strong:focus { outline: none; }
  .note strong:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
  .cols { display: grid; gap: var(--space-5); align-items: start; }
  @container (min-width: 44rem) { .cols.two { grid-template-columns: minmax(15rem, 19rem) minmax(0, 1fr); } }
  @container (min-width: 30rem) { .cols:not(.two) { max-width: 30rem; } }
</style>
