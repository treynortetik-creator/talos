<script lang="ts">
  // One review (boards ReviewOpen*, ReviewAsk*, ReviewReject*, ReviewOwn*, ReviewOwnDone*, ReviewDecided*, ReviewBeaten*): the change, and the person's decision. Enter
  // never sends one: the form's first button is a hidden one that sends nothing. A question and a reason are needed, and their words are kept on the device.
  import { enhance } from '$app/forms';
  import { onMount, untrack } from 'svelte';
  import { dayOf, formatTime } from '#lib/dates.ts';
  import { clearDraft, readWords, wordsKey, writeWords } from '#lib/draft.ts';
  import { diffPanels } from '#lib/diffview.ts';
  import { changePanels, dayAt, nameOf, outcomeOf, recently } from '#lib/reviewsview.ts';
  import type { ProposalView } from '#lib/server/types-reviews.ts';
  import { W } from '#lib/words.ts';
  import ChangeView from './ChangeView.svelte';
  import Icon from './Icon.svelte';
  import PlaceMark from './PlaceMark.svelte';
  import ReviewBeaten from './ReviewBeaten.svelte';
  import ReviewNotes from './ReviewNotes.svelte';
  import Why from './Why.svelte';
  import { createSender, focusId } from './sender.svelte.ts';

  type Beaten = { did: string; who: string | null; asOwner: boolean | null; at: string | null };
  type Form = { screen?: string; mode?: string; note?: string; token?: string | null; error?: string | null; beaten?: Beaten | null; revision?: number | null } | null | undefined;
  type Data = { view: ProposalView; kind: string; owner: string | null; nextId: string | null; now: string; token: string };
  let { data, form, deviceKey, zone }: { data: Data; form: Form; deviceKey: string; zone: string } = $props();
  const w = W.review;
  const v = $derived(data.view);
  const p = $derived(v.proposal);
  const kind = $derived(data.kind);
  const today = $derived(dayOf(data.now, zone));
  const who = $derived(p.proposer.name);
  const first = $derived(p.proposer.first);
  // The revision the person read: it goes back with every answer, and is never taken from a newer load. Only "I have read it again" moves it.
  let rev = $state(untrack(() => form?.revision ?? data.view.proposal.revision));
  $effect(() => {
    if (form?.revision) rev = form.revision;
  });
  const changed = $derived(rev !== p.revision);
  const asOwner = $derived(p.decideAs.includes('owner'));
  const pageHref = $derived(p.page ? `/page/${p.page.id}` : null);
  const next = $derived(data.nextId ? `/reviews/${data.nextId}` : '/reviews');
  const screen = $derived(form?.screen ?? 'none');
  const left = $derived(screen === 'left');
  const subMode = $derived<'ask' | 'reject' | null>(!left && screen !== 'beaten' && (form?.mode === 'ask' || form?.mode === 'reject') && (kind === 'open' || (kind === 'asked' && form?.mode === 'reject')) ? (form.mode as 'ask' | 'reject') : null);
  const moved = $derived(p.pageMoved && p.state === 'open');
  const decided = $derived(p.state === 'merged');
  const out = $derived(outcomeOf(p));

  // What is drawn: the change as the core worked it out, or, when the page has moved, against the page as it is today.
  const proposed = $derived(v.proposedBody ?? v.baseBody ?? '');
  const panels = $derived(moved && v.current ? (diffPanels(v.current.body, proposed) ?? 'tooLarge') : changePanels(v));
  const heads = $derived<[string, string]>(decided ? [w.before, w.now] : [w.now, w.withChange]);

  let note = $state(untrack(() => form?.note ?? ''));
  let ready = $state(false);
  let leaving = false;
  const mode = $derived(subMode ?? (left ? 'reject' : null));
  const key = $derived(mode ? wordsKey(deviceKey, `review-${p.id}-${mode}`) : null);
  const sender = createSender({
    refresh: true,
    sent: (path) => /^\/reviews\/[0-9a-f-]{36}$/i.test(path),
    onSent: () => { leaving = true; for (const m of ['ask', 'reject']) clearDraft(localStorage, wordsKey(deviceKey, `review-${p.id}-${m}`)); },
    onFailure: (d) => {
      const x = d as { note?: string; screen?: string } | undefined;
      if (x?.note && !note) note = x.note;
      // someone else decided first: what was written for a decision that cannot be sent is not kept to be sent again
      if (x?.screen === 'beaten') for (const m of ['ask', 'reject']) clearDraft(localStorage, wordsKey(deviceKey, `review-${p.id}-${m}`));
    },
    focus: (d) => focusFor(d as { screen?: string; mode?: string } | undefined),
  });
  const shown = $derived(sender.netFailed ? 'unsure' : screen);
  const token = $derived(form?.token ?? data.token);
  const TARGETS = ['approve', 'ask', 'reject', 'withdraw'];
  const retry = $derived([sender.last, form?.mode].find((x): x is string => typeof x === 'string' && TARGETS.includes(x)) ?? 'approve');

  onMount(() => {
    ready = true;
  });
  // The words come back from where they were kept: the answer that said no carries them, and so does the device. (The screen can be made again between the two,
  // with the answer arriving after: so this looks again when either turns up, and never writes over words that are there.)
  let restoredFor: string | null = null;
  $effect(() => {
    if (form?.note && !note) note = form.note;
  });
  $effect(() => {
    if (!ready || !key || restoredFor === key) return;
    // (another box than the last: the words of the one are not the words of the other)
    if (restoredFor !== null) note = '';
    restoredFor = key;
    if (!note) {
      const d = readWords(localStorage, key, ['note'] as const);
      if (d) note = d.note;
    }
  });
  $effect(() => {
    if (!ready || leaving || !key || restoredFor !== key) return;
    if (note.trim()) writeWords(localStorage, key, { note });
    else clearDraft(localStorage, key);
  });

  function focusFor(d: { screen?: string; mode?: string } | undefined): Promise<void> | void {
    const s = d?.screen;
    const id = s === 'none' && (d as { act?: string } | undefined)?.act === 'reread' ? (d?.mode === 'ask' || d?.mode === 'reject' ? 'note' : 'decision-h') : s === 'none' && (d?.mode === 'ask' || d?.mode === 'reject') ? 'sub-h' : s === 'invalid' ? 'note' : s === 'moved' ? 'moved-h' : ({ beaten: 'beaten-h', changed: 'changed-h', left: 'left-h', failed: 'failed-h', refused: 'refused-h', signedout: 'signedout-h', unsure: 'unsure-h', gone: 'gone-h' } as Record<string, string>)[String(s)];
    return focusId(id ?? null);
  }
  const needed = $derived(shown === 'invalid' ? (subMode === 'ask' || (form?.mode === 'ask') ? w.questionNeeded : w.reasonNeeded) : '');
  const sentAt = $derived(dayAt(p.createdAt, zone, today));
  const decidedAt = $derived(recently(p.decidedAt ?? p.createdAt, zone, today));
  const title = $derived(W.titleOf(p.title));
</script>

<svelte:head><title>{title}{W.titleSuffix}</title></svelte:head>

<div class="review">
  <a class="back" href="/reviews"><Icon name="back" size={20} />{w.back}</a>

  {#if shown === 'beaten'}<ReviewBeaten mode={form?.mode ?? 'none'} beaten={form?.beaten ?? null} proposer={first} {pageHref} {note} {zone} />{/if}

  <form method="POST" action="?/stay" use:enhance={sender.submit} data-ready={ready ? '' : undefined} novalidate>
    <input type="hidden" name="token" value={token} />
    <input type="hidden" name="revision" value={rev} />
    <input type="hidden" name="mode" value={subMode ?? 'none'} />
    <button type="submit" class="default-btn" formaction="?/stay" tabindex="-1" aria-hidden="true" disabled={sender.busy}></button>
    <ReviewNotes screen={shown} busy={sender.busy} {retry} proposer={first} {changed} shown={p.revision} />

    {#if subMode}
      <header class="head">
        <h1 class="title" id="sub-h" tabindex="-1">{subMode === 'ask' ? w.askTitle(who) : w.rejectTitle}</h1>
      </header>
      <div class="field">
        <label for="note" class="label">{subMode === 'ask' ? w.askLabel : w.rejectLabel}</label>
        <textarea id="note" name="note" rows="6" class="input read" bind:value={note} aria-invalid={needed ? 'true' : undefined} aria-describedby="note-help" spellcheck="true"></textarea>
        <p id="note-help" class="meta" class:wrong={!!needed}>{needed || (subMode === 'ask' ? w.askBody(who) : w.rejectHint(who))}</p>
      </div>
      <div class="actions">
        {#if subMode === 'ask'}
          <button type="submit" class="btn btn-main" formaction="?/ask" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.askSend}</button>
        {:else}
          <button type="submit" class="btn btn-main" formaction="?/reject" disabled={sender.busy || (ready && !note.trim())} aria-busy={sender.busy ? 'true' : undefined}>{w.rejectSend}</button>
        {/if}
        <button type="submit" class="btn" formaction="?/back" disabled={sender.busy}>{w.goBack}</button>
      </div>
      <p class="meta draft" role="status">{#if ready && note.trim()}{w.notSent}{/if}</p>
    {:else}
      {#if pageHref || p.place}
        <p class="place label"><PlaceMark kind={p.place.kind} size={18} /><span>{W.placeLine(p.place.kind, p.place.name, p.place.name)}</span></p>
      {/if}
      <h1 class="title"><bdi>{title}</bdi></h1>

      {#if kind === 'open'}
        <p class="meta">{w.opened(who, sentAt, asOwner)}</p>
      {:else if kind === 'own'}
        <p class="meta">{w.yourOwn(sentAt)}</p>
      {:else if kind === 'ownDone'}
        <h2 class="section">{w.ownDoneTitle}</h2>
        <p class="meta">{w.ownDoneBody(formatTime(p.decidedAt ?? p.createdAt, zone), p.ownerTold ? data.owner : null)}</p>
      {:else if kind === 'decidedByMe'}
        <h2 class="section">{w.decidedTitle}</h2>
        <p class="meta">{p.state === 'merged' ? w.youApproved(decidedAt, who) : w.youRejected(decidedAt, who)}</p>
        {#if p.state === 'rejected' && p.note}<p class="quote read">"{p.note}"</p>{/if}
      {:else if kind === 'decidedByOther' && out}
        <h2 class="section">{w.othersTitle(nameOf(out.who, 'Someone'))}</h2>
        <p class="meta">{w.othersLine(nameOf(out.who, 'Someone'), out.did, recently(out.at, zone, today))}</p>
        {#if p.state === 'rejected' && p.note}<p class="quote read">"{p.note}"</p>{/if}
      {:else if kind === 'asked'}
        <h2 class="section">{w.youAskedTitle(who)}</h2>
        <p class="meta">{w.youAskedBody(who)}</p>
        <p class="quote read"><strong>{w.yourQuestion}</strong> "{p.note}"</p>
      {:else if out?.did === 'withdrawn'}
        <p class="meta">{w.withdrawnLine(nameOf(p.proposer))}</p>
      {:else}
        <p class="meta">{w.expiredLine}</p>
      {/if}

      {#if left}
        <section class="note note-amber" aria-labelledby="left-h"><strong id="left-h" tabindex="-1">{w.leftTitle(who)}</strong><p>{w.leftBody}</p></section>
      {/if}

      <ChangeView {panels} left={heads[0]} right={heads[1]} fields={v.fields} legend={moved ? '' : decided ? w.legendDecided : kind === 'open' || kind === 'own' ? w.legend(kind === 'own' ? W.you.toLowerCase() : first) : w.legendDecided} ids={['rv-l', 'rv-r']} />
      {#if moved}
        <p class="note note-amber" role="status"><strong id="moved-h" tabindex="-1">{w.moved(first)}</strong></p>
      {/if}
      <Why reason={p.reason} source={p.source} reviewBy={p.reviewBy} />

      {#if left || (kind === 'asked' && p.can.decide)}
        <section class="panel decide" aria-labelledby="decision-h">
          <h2 id="decision-h" class="section" tabindex="-1">{w.decision}</h2>
          {#if left}
            <div class="field">
              <label for="note" class="label">{w.rejectLabel}</label>
              <textarea id="note" name="note" rows="5" class="input read" bind:value={note} aria-invalid={needed ? 'true' : undefined} aria-describedby="note-help" spellcheck="true"></textarea>
              <p id="note-help" class="meta" class:wrong={!!needed}>{needed || w.rejectHint(who)}</p>
            </div>
            <div class="actions"><button type="submit" class="btn btn-danger" formaction="?/reject" disabled={sender.busy || (ready && !note.trim())} aria-busy={sender.busy ? 'true' : undefined}>{w.rejectSend}</button></div>
          {:else}
            <div class="actions"><button type="submit" class="btn btn-danger" formaction="?/rejectScreen" disabled={sender.busy}>{w.reject}</button></div>
          {/if}
        </section>
      {:else if kind === 'open'}
        <section class="panel decide" aria-labelledby="decision-h">
          <h2 id="decision-h" class="section" tabindex="-1">{w.decision}</h2>
          <p class="quiet">{w.decisionBody(p.place.name)}</p>
          <div class="actions">
            <button type="submit" class="btn btn-main" formaction="?/approve" disabled={sender.busy || moved} aria-busy={sender.busy ? 'true' : undefined} aria-describedby={moved ? 'moved-h' : undefined}>{w.approve}</button>
            <button type="submit" class="btn" formaction="?/askScreen" disabled={sender.busy}>{w.ask}</button>
            <button type="submit" class="btn btn-danger" formaction="?/rejectScreen" disabled={sender.busy}>{w.reject}</button>
          </div>
        </section>
      {:else if kind === 'own'}
        <section class="panel decide" aria-labelledby="decision-h">
          <h2 id="decision-h" class="section" tabindex="-1">{w.ownTitle}</h2>
          <p class="quiet">{asOwner ? w.ownOwner : w.ownCurator(data.owner)}</p>
          <div class="actions">
            <button type="submit" class="btn btn-main" formaction="?/approve" disabled={sender.busy || moved} aria-busy={sender.busy ? 'true' : undefined} aria-describedby={moved ? 'moved-h' : undefined}>{w.approveOwn}</button>
            {#if data.owner}<a class="btn" href="/reviews">{w.leaveFor(data.owner)}</a>{/if}
            <button type="submit" class="btn btn-danger" formaction="?/withdraw" disabled={sender.busy}>{w.takeBack}</button>
          </div>
        </section>
      {:else}
        <div class="actions">
          {#if kind === 'ownDone'}{#if pageHref}<a class="btn btn-main" href={`${pageHref}#his-h`}>{w.seeHistory}</a>{/if}{:else if pageHref}<a class="btn btn-main" href={pageHref}>{w.openPage}</a>{/if}
          <a class="btn" href={next}>{w.nextReview}</a>
        </div>
      {/if}
    {/if}
  </form>
</div>

<style>
  .review { max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); text-decoration: none; margin-top: calc(var(--space-2) * -1); }
  form { display: grid; gap: var(--space-4); }
  .place { display: flex; align-items: center; gap: var(--space-2); margin-top: var(--space-2); }
  .decide { display: grid; gap: var(--space-3); max-width: var(--form-max); }
  .field { display: grid; gap: var(--space-2); max-width: var(--form-max); }
  .input { width: 100%; min-width: 0; padding: var(--space-3) var(--space-4); color: var(--text); background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner); resize: vertical; }
  .input[aria-invalid='true'] { border-color: var(--brick); border-width: var(--stroke); }
  .wrong { font-weight: 700; color: var(--brick); }
  .quote { background: var(--surface); border: var(--hairline) solid var(--line); border-radius: var(--corner); padding: var(--space-3) var(--space-4); white-space: pre-wrap; max-width: var(--form-max); }
  .btn-danger { color: var(--brick); border-color: var(--brick); }
  .btn-danger:hover { background: var(--brick-tint); color: var(--brick); }
  .btn-danger:disabled { color: var(--off-text); border-color: var(--line); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-4); align-items: center; }
  @media (max-width: 699.98px) { .actions .btn { width: 100%; } }
  .draft { min-height: var(--lh-meta); }
  .default-btn { display: none; }
  #sub-h:focus, #decision-h:focus, strong[tabindex='-1']:focus { outline: none; }
  #sub-h:focus-visible, #decision-h:focus-visible, strong[tabindex='-1']:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
