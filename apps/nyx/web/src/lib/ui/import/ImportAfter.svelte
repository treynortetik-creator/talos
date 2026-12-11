<script lang="ts">
  // Steps 3 and the screens around it: bringing in (asked again until it is done, by the browser's own timer), done with undo, and a run that is over (failed, cancelled, expired).
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { invalidate } from '$app/navigation';
  import { page } from '$app/state';
  import { dayOf, formatDay, formatUntil } from '#lib/dates.ts';
  import type { ImportRun } from '#lib/server/types-import.ts';
  import { W } from '#lib/words.ts';
  import StepsLine from '../StepsLine.svelte';

  type Form = { screen?: string; archived?: number; restored?: number; words?: string } | null;
  let { run, now, zone, form }: { run: ImportRun; now: string; zone: string; form: Form } = $props();
  const w = W.import;
  const r = $derived(run.result);
  const going = (): string => (run.place.kind === 'team' ? '/team' : run.place.kind === 'company' ? '/company' : '/');

  // A commit that takes a while: the browser asks for the run again every 2 seconds, until it is done or failed. (Only the browser runs the timer.)
  $effect(() => {
    if (run.state !== 'committing') return;
    const t = setInterval(() => void invalidate('import:run'), 2_000);
    return () => clearInterval(t);
  });

  // Undo is offered while the core says it can be (a time in the future); the question is the address's `?undo=ask`, so it works with scripts off.
  const canUndo = $derived(run.state === 'done' && run.undoUntil !== null && Date.parse(run.undoUntil) > Date.parse(now) && form?.screen !== 'undone' && run.undoneAt === null);
  // an undo that stopped partway is finished, not started again: the owner already said yes to it, so there is no second question
  const finishing = $derived(run.state === 'done' && run.undo !== null && !run.undo.finished && run.undoneAt === null && form?.screen !== 'undone');
  const refusal = $derived(
    form?.screen === 'undoNotDone' ? w.undo.notDone : form?.screen === 'undoTooLate' ? w.undo.tooLate : form?.screen === 'undoBusy' ? w.undo.busy : form?.screen === 'undoFailed' ? w.undo.failed : null,
  );
  // the question is open on the address's `?undo=ask`, and stays open after an undo that did not go through (so the same press can be tried again)
  const asking = $derived(canUndo && r !== null && (page.url.searchParams.get('undo') === 'ask' || refusal !== null));
  let busy = $state(false);
  // one press is one send: a second press while the first is on its way does nothing
  const guard: SubmitFunction = ({ cancel }) => {
    if (busy) return cancel();
    busy = true;
    return async ({ update }) => {
      await update({ reset: false });
      busy = false;
    };
  };
  const title = $derived(run.state === 'committing' ? w.titles.committing : run.state === 'done' ? w.titles.done : w.titles[run.state as 'failed' | 'cancelled' | 'expired']);
</script>

<svelte:head><title>{title}{W.titleSuffix}</title></svelte:head>

<div class="screen">
  <h1 id="import-h" class="title" tabindex="-1">{title}</h1>

  {#if run.state === 'committing'}
    <StepsLine step={2} steps={w.steps} label={w.stepsLabel} doneWord={w.stepDone} />
    <section class="panel">
      <p class="brief-text" role="status">{w.committing.working}</p>
      <p class="read">{w.committing.body}</p>
    </section>
  {:else if run.state === 'done' && r}
    <StepsLine step={3} steps={w.steps} label={w.stepsLabel} doneWord={w.stepDone} />
    {#if form?.screen === 'moved'}<div class="note note-blue" role="status"><p>{w.check.moved}</p></div>{/if}
    {#if run.undoneAt && form?.screen !== 'undone'}
      <div class="note note-blue" role="status"><p>{w.undo.undoneOn(formatDay(dayOf(run.undoneAt, zone)))}</p></div>
    {/if}
    <section class="panel" aria-labelledby="done-h">
      <h2 id="done-h" class="sr-only">{w.titles.done}</h2>
      <p class="brief-text">{w.done.line(r.created, r.updated)}</p>
      <ul class="rest dots" aria-label={w.done.restLabel}>
        {#if r.unchanged}<li>{w.done.unchanged(r.unchanged)}</li>{/if}
        {#if r.skipped}<li>{w.done.skipped(r.skipped)}</li>{/if}
        {#if r.refused}<li>{w.done.refused(r.refused)}</li>{/if}
        {#if r.archivedLeftAlone}<li>{w.done.leftAlone(r.archivedLeftAlone)}</li>{/if}
        <li>{w.done.links(r.linksResolved, r.linksUnresolved)}</li>
      </ul>
      <div class="actions"><a class="btn btn-main" href={going()}>{w.done.go(run.place.name)}</a></div>
    </section>

    {#if form?.screen === 'undone'}
      <section class="note note-blue" role="status">
        <p>{w.undo.done(form.archived ?? 0, form.restored ?? 0)}</p>
        {#if form.words}<p>{form.words}</p>{/if}
      </section>
    {/if}
    {#if refusal}<div class="note note-brick" role="alert"><p>{refusal}</p></div>{/if}
    {#if finishing && run.undo}
      <section class="panel undo" aria-labelledby="finish-h">
        <h2 id="finish-h" class="section">{w.undo.finishTitle}</h2>
        <p class="read">{w.undo.finishSaid(formatDay(dayOf(run.undo.startedAt, zone)), run.undo.done, run.undo.total)}</p>
        <p class="read">{w.undo.finishHint}</p>
        <div class="actions">
          <form method="POST" action="?/undo" use:enhance={guard}><button type="submit" class="btn btn-main" disabled={busy}>{w.undo.finishButton}</button></form>
        </div>
      </section>
    {/if}
    {#if canUndo && r}
      <section class="panel undo" aria-labelledby="undo-h">
        <h2 id="undo-h" class="section">{w.undo.button}</h2>
        {#if run.undoUntil}<p class="meta">{w.undo.window(formatUntil(run.undoUntil, zone, now))}</p>{/if}
        {#if asking}
          <p class="read">{w.undo.ask(r.created, r.updated)}</p>
          <div class="actions">
            <form method="POST" action="?/undo" use:enhance={guard}><button type="submit" class="btn btn-main" disabled={busy}>{w.undo.confirm}</button></form>
            <a class="btn" href={`/import/${run.id}`}>{w.undo.keep}</a>
          </div>
        {:else}
          <form method="GET" action={`/import/${run.id}`}><input type="hidden" name="undo" value="ask" /><button type="submit" class="btn">{w.undo.button}</button></form>
        {/if}
      </section>
    {/if}
  {:else}
    <section class="panel">
      <p class="read">{run.state === 'failed' ? w.ended.failed : run.state === 'cancelled' ? w.ended.cancelled : w.ended.expired}</p>
      <div class="actions"><a class="btn btn-main" href="/import">{w.ended.again}</a></div>
    </section>
  {/if}
</div>

<style>
  .screen { display: grid; gap: var(--space-5); max-width: var(--form-max); }
  .screen > .title:focus { outline: none; }
  .panel { display: grid; gap: var(--space-3); }
  .rest { display: grid; gap: var(--space-1); }
  @media (max-width: 699.98px) { .actions .btn, .actions form { width: 100%; } .actions form .btn { width: 100%; } }
</style>
