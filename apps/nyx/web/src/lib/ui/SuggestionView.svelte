<script lang="ts">
  // A suggestion the person made (boards SuggestSent*, SuggestApproved*): where it is, what they sent, and what they can do. In the same screen, in plain words,
  // the other things that can have happened to it: approved by someone else, rejected, a question for the person, taken back, run out.
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { onMount, untrack } from 'svelte';
  import { dayOf, formatDay, formatDayTime } from '#lib/dates.ts';
  import { clearDraft, readWords, wordsKey, writeWords } from '#lib/draft.ts';
  import { changePanels, nameOf, summaryOf, todayAt } from '#lib/reviewsview.ts';
  import { signInHref } from '#lib/returnto.ts';
  import type { ProposalView } from '#lib/server/types-reviews.ts';
  import { W } from '#lib/words.ts';
  import ChangeView from './ChangeView.svelte';
  import Field from './Field.svelte';
  import Icon from './Icon.svelte';
  import Why from './Why.svelte';
  import { createSender, focusId } from './sender.svelte.ts';

  type Form = { screen?: string; answer?: string; words?: string; token?: string | null; mode?: string; error?: string | null } | null | undefined;
  let { data, form, deviceKey, zone }: { data: { view: ProposalView; owner: string | null; now: string; token: string }; form: Form; deviceKey: string; zone: string } = $props();
  const w = W.suggestion;
  const v = $derived(data.view);
  const p = $derived(v.proposal);
  const today = $derived(dayOf(data.now, zone));
  const owner = $derived(p.reviewer && !p.reviewer.me ? p.reviewer.name : null);
  const sum = $derived(summaryOf(v));
  const panels = $derived(changePanels(v));
  const proposed = $derived(v.proposedBody ?? v.baseBody ?? '');
  const pageHref = $derived(p.page ? `/page/${p.page.id}` : null);
  const asker = $derived([...p.events].reverse().find((e) => e.kind === 'asked')?.by ?? p.reviewer);
  const kind = $derived(p.state === 'merged' ? (p.selfApproved && p.decidedBy?.me ? 'own' : 'approved') : p.state);

  let a = $state(untrack(() => form?.answer ?? ''));
  let words = $state(untrack(() => form?.words || proposed));
  let ready = $state(false);
  let leaving = false;
  const key = $derived(wordsKey(deviceKey, `suggestion-${p.id}`));
  const dirty = $derived(a.trim() !== '' || words !== proposed);
  const sender = createSender({
    refresh: true,
    sent: (path) => /^\/suggestion\/[0-9a-f-]{36}$/i.test(path),
    onSent: () => { leaving = true; clearDraft(localStorage, key); },
    onFailure: (d) => { const x = d as { answer?: string; words?: string } | undefined; if (x) { if (!a) a = x.answer ?? ''; if (words === proposed) words = x.words || words; } },
    focus: (d) => focusId(({ moved: 'moved-h', decided: 'decided-h', failed: 'failed-h', refused: 'refused-h', signedout: 'signedout-h', unsure: 'unsure-h', gone: 'gone-h', invalid: 'answer-needed' } as Record<string, string>)[String((d as { screen?: string } | undefined)?.screen)] ?? null),
  });
  const screen = $derived(sender.netFailed ? 'unsure' : (form?.screen ?? 'none'));
  const token = $derived(form?.token ?? data.token);
  const retry = $derived([sender.last, form?.mode].find((x): x is string => typeof x === 'string' && ['approve', 'answer', 'resubmit', 'withdraw'].includes(x)) ?? 'withdraw');

  onMount(() => {
    if (p.state === 'changes_requested' && !form?.answer && !form?.words) {
      const d = readWords(localStorage, key, ['answer', 'words', 'q'] as const);
      // (a draft is for the question it answered: when the question has changed, it is not kept)
      if (d && d.q === (p.note ?? '')) { a = d.answer; words = d.words || proposed; }
      else if (d) clearDraft(localStorage, key);
    }
    ready = true;
  });
  $effect(() => {
    if (!ready || leaving || p.state !== 'changes_requested') return;
    if (dirty) writeWords(localStorage, key, { answer: a, words: words === proposed ? '' : words, q: p.note ?? '' });
    else clearDraft(localStorage, key);
  });
  const sentOn = $derived(formatDayTime(p.createdAt, zone));
</script>

<svelte:head><title>{kind === 'own' ? w.approvedTitle : kind === 'open' ? w.sentTitle(owner) : kind === 'approved' ? w.approvedByTitle(nameOf(p.decidedBy, '')) : kind === 'rejected' ? w.rejectedTitle(nameOf(p.decidedBy, '')) : kind === 'changes_requested' ? w.questionTitle(asker && !asker.me ? asker.name : null) : kind === 'withdrawn' ? w.withdrawnTitle : w.expiredTitle}{W.titleSuffix}</title></svelte:head>

<div class="sug">
  {#if pageHref}<a class="back" href={pageHref}><Icon name="back" size={20} /><bdi>{p.page?.title}</bdi></a>{:else}<a class="back" href="/"><Icon name="back" size={20} />{W.nav.mine}</a>{/if}

  <form method="POST" action="?/stay" use:enhance={sender.submit} data-ready={ready ? '' : undefined} novalidate>
    <input type="hidden" name="token" value={token} />
    <input type="hidden" name="revision" value={p.revision} />
    <button type="submit" class="default-btn" formaction="?/stay" tabindex="-1" aria-hidden="true" disabled={sender.busy}></button>

    {#if screen === 'moved'}
      <section class="note note-amber" aria-labelledby="moved-h"><strong id="moved-h" tabindex="-1">{w.pageChangedTitle}</strong><p>{w.pageChangedBody}</p></section>
    {/if}
    {#if screen === 'decided'}
      <section class="note note-amber" aria-labelledby="decided-h"><strong id="decided-h" tabindex="-1">{w.decidedFirstTitle}</strong><p>{w.decidedFirstBody}</p></section>
    {/if}
    {#if screen === 'failed'}
      <section class="note note-brick" aria-labelledby="failed-h">
        <strong id="failed-h" tabindex="-1">{w.failedTitle}</strong><p>{w.failedBody}</p>
        <button type="submit" class="btn" formaction={`?/${retry}`} disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.tryAgain}</button>
      </section>
    {/if}
    {#if screen === 'unsure'}
      {@const m = w.maybeBody()}
      <section class="note note-brick" aria-labelledby="unsure-h"><strong id="unsure-h" tabindex="-1">{w.maybeTitle}</strong><p>{m.before}<a href="/">{m.link}</a>{m.after}</p></section>
    {/if}
    {#if screen === 'gone'}
      <section class="note note-brick" aria-labelledby="gone-h"><strong id="gone-h" tabindex="-1">{w.goneTitle}</strong><p>{w.goneBody}</p></section>
    {/if}
    {#if screen === 'refused'}
      <section class="note note-brick" aria-labelledby="refused-h"><strong id="refused-h" tabindex="-1">{w.refused}</strong></section>
    {/if}
    {#if screen === 'signedout'}
      <section class="note note-brick" aria-labelledby="signedout-h">
        <strong id="signedout-h" tabindex="-1">{W.signedOut}</strong><p>{w.notSent}</p>
        <a class="btn" href={signInHref(page.url.pathname, page.url.search)} data-sveltekit-reload>{W.signIn.title}</a>
      </section>
    {/if}

    {#if kind === 'open'}
      <header class="head"><h1 class="title">{w.sentTitle(owner)}</h1><p class="meta">{w.sentLine(todayAt(p.createdAt, zone, today), sum.old, data.owner ? (data.owner === owner ? 'they' : data.owner) : 'the owner')}</p></header>
      <section class="panel where" aria-labelledby="where-h">
        <h2 id="where-h" class="section">{w.where}</h2>
        <ol class="steps">
          <li><span class="n done" aria-hidden="true"><Icon name="tick" size={16} /></span><div><strong>{w.stepSent}</strong><p class="meta">{sentOn}</p></div></li>
          <li><span class="n" aria-hidden="true">2</span><div><strong>{w.waiting(owner)}</strong><p class="meta">{p.can.decide ? w.curatorCan : w.waitingPlain}</p></div></li>
          <li><span class="n" aria-hidden="true">3</span><div><strong>{w.answerOf(owner)}</strong><p class="meta">{w.answerBody}</p></div></li>
        </ol>
      </section>
    {:else if kind === 'own'}
      <header class="head"><h1 class="title">{w.approvedTitle}</h1><p class="meta">{w.approvedLine(todayAt(p.decidedAt ?? p.createdAt, zone, today), sum.neu, p.place.name, p.ownerTold ? data.owner : null)}</p></header>
      <section class="panel" aria-labelledby="hist-h">
        <h2 id="hist-h" class="section">{w.history}</h2>
        <p class="read">{w.historyLine(w.changed(sum.old, sum.neu), W.you.toLowerCase(), formatDayTime(p.decidedAt ?? p.createdAt, zone))}</p>
      </section>
    {:else if kind === 'approved'}
      <header class="head"><h1 class="title">{w.approvedByTitle(nameOf(p.decidedBy))}</h1><p class="meta">{w.approvedByLine(nameOf(p.decidedBy), formatDay(dayOf(p.decidedAt ?? p.createdAt, zone)))}</p></header>
    {:else if kind === 'rejected'}
      <header class="head"><h1 class="title">{w.rejectedTitle(nameOf(p.decidedBy))}</h1></header>
      <section class="panel" aria-labelledby="reason-h"><h2 id="reason-h" class="small-head">{w.reasonLabel}</h2><p class="read said">{p.note}</p></section>
    {:else if kind === 'changes_requested'}
      <header class="head"><h1 class="title">{w.questionTitle(asker && !asker.me ? asker.name : null)}</h1><p class="meta">{w.questionBody}</p></header>
      <section class="panel" aria-labelledby="q-h"><h2 id="q-h" class="small-head">{asker && !asker.me ? asker.name : W.you}</h2><p class="read said">{p.note}</p></section>
    {:else if kind === 'withdrawn'}
      <header class="head"><h1 class="title">{w.withdrawnTitle}</h1><p class="meta">{w.withdrawnBody}</p></header>
    {:else}
      <header class="head"><h1 class="title">{w.expiredTitle}</h1><p class="meta">{w.expiredBody}</p></header>
    {/if}

    {#if kind === 'open' || kind === 'own' || kind === 'approved' || kind === 'changes_requested' || kind === 'rejected' || kind === 'withdrawn' || kind === 'expired'}
      <section class="sent" aria-labelledby="sent-h">
        <h2 id="sent-h" class="section">{w.youSent}</h2>
        <ChangeView {panels} left={W.review.now} right={W.suggest.with} fields={v.fields} ids={['sg-l', 'sg-r']} />
        <Why reason={p.reason} source={p.source} reviewBy={p.reviewBy} why={w.why} from={w.from} />
      </section>
    {/if}

    {#if kind === 'changes_requested' && p.can.answer}
      {#if p.pageMoved || screen === 'moved'}
        <section class="note note-amber" aria-labelledby="moved-now-h"><strong id="moved-now-h">{w.pageChangedTitle}</strong><p>{w.pageChangedBody}</p></section>
      {:else}
        <div class="fields">
          <Field id="answer" name="answer" label={w.answerLabel} multiline rows={4} error={screen === 'invalid' ? w.answerNeeded : ''} bind:value={a} />
          <Field id="words" name="words" label={w.wordsLabel} multiline rows={10} bind:value={words} />
        </div>
      {/if}
    {/if}

    <div class="actions">
      {#if kind === 'open'}
        <a class="btn btn-main" href="/">{w.backToMine}</a>
        {#if p.can.decide}<button type="submit" class="btn" formaction="?/approve" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.approveMyself}</button>{/if}
      {:else if kind === 'own'}
        {#if pageHref}<a class="btn btn-main" href={pageHref}>{w.openPage}</a><a class="btn" href={`${pageHref}#his-h`}>{w.seeHistory}</a>{/if}
      {:else if kind === 'changes_requested' && p.can.answer && !p.pageMoved && screen !== 'moved'}
        <button type="submit" class="btn btn-main" formaction="?/answer" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.sendAnswer}</button>
        <button type="submit" class="btn" formaction="?/resubmit" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.sendWords}</button>
      {:else if (kind === 'withdrawn' || kind === 'expired') && p.can.resubmit}
        <button type="submit" class="btn btn-main" formaction="?/resubmit" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.sendAgain}</button>
        <a class="btn" href="/">{w.backToMine}</a>
      {:else}
        <a class="btn btn-main" href="/">{w.backToMine}</a>
        {#if pageHref}<a class="btn" href={pageHref}>{w.openPage}</a>{/if}
      {/if}
      {#if p.can.withdraw}<button type="submit" class="btn" formaction="?/withdraw" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.takeBack}</button>{/if}
    </div>
    {#if kind === 'changes_requested' && p.can.answer}<p class="meta draft" role="status">{#if ready && dirty}{w.notSent}{/if}</p>{/if}
  </form>

  {#if kind === 'changes_requested' && p.can.answer && (p.pageMoved || screen === 'moved') && pageHref}
    <!-- the page moved: the words go to the suggest screen, on the page as it is now (a post to another page, so no script is needed and none is used) -->
    <form method="POST" action={`${pageHref}/suggest?/start`}>
      <input type="hidden" name="body" value={words} />
      <input type="hidden" name="reason" value={p.reason} />
      <input type="hidden" name="source_text" value={p.source.text} />
      <input type="hidden" name="source_date" value={p.source.date} />
      <input type="hidden" name="source_link" value={p.source.link ?? ''} />
      <input type="hidden" name="review_by" value={p.reviewBy ?? ''} />
      <button type="submit" class="btn btn-main">{w.suggestAgain}</button>
    </form>
  {/if}
</div>

<style>
  .sug { max-width: var(--form-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); text-decoration: none; margin-top: calc(var(--space-2) * -1); }
  form { display: grid; gap: var(--space-5); }
  .head { display: grid; gap: var(--space-2); }
  .where, .sent { display: grid; gap: var(--space-4); }
  .steps { display: grid; gap: var(--space-4); list-style: none; padding: 0; margin: 0; }
  .steps li { display: grid; grid-template-columns: var(--space-5) 1fr; gap: var(--space-3); align-items: start; }
  .n { display: inline-flex; align-items: center; justify-content: center; width: var(--space-5); height: var(--space-5); border: var(--hairline) solid var(--edge); border-radius: 50%; font: 700 var(--t-meta)/1 var(--font-app); }
  .n.done { background: var(--lake); color: var(--on-lake); border-color: var(--lake); }
  .fields { display: grid; gap: var(--space-4); }
  .said { white-space: pre-wrap; }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-4); align-items: center; }
  @media (max-width: 699.98px) { .actions .btn { width: 100%; } }
  .draft { min-height: var(--lh-meta); }
  .note-brick > p, .note-amber > p { color: var(--text); }
  .default-btn { display: none; }
  strong[tabindex='-1']:focus { outline: none; }
  strong[tabindex='-1']:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
