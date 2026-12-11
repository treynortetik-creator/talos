<script lang="ts">
  // Step 2: what WILL happen, before anything is saved. The headline, what is left out and why, the sections, the links, the held-back files, the list, and the way on or out.
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import type { SubmitFunction } from '$app/forms';
  import { heldItem, notBroughtRows, readyCount, sameTitleCount, untilWords } from '#lib/import.ts';
  import type { Show } from '#lib/import.ts';
  import type { ImportItem, ImportRun } from '#lib/server/types-import.ts';
  import { W } from '#lib/words.ts';
  import StepsLine from '../StepsLine.svelte';
  import ImportHeld from './ImportHeld.svelte';
  import ImportList from './ImportList.svelte';
  import { focusHeading } from './focus.ts';

  type Form = { screen?: string; n?: number; paths?: string[] } | null;
  let { run, zone, now, show, items, nextCursor, held, heldMore, failedCommit = false, form }: { run: ImportRun; zone: string; now: string; show: Show | null; items: ImportItem[]; nextCursor: string | null; held: ImportItem[]; heldMore: number; failedCommit?: boolean; form: Form } = $props();
  const w = W.import;
  const c = $derived(run.counts);
  const ready = $derived(readyCount(c));
  const out = $derived(notBroughtRows(run.reasons));
  const same = $derived(sameTitleCount(run.reasons));
  const canRelease = $derived(held.some((h) => heldItem(h).releasable));
  // how many files the core has brought back for checking so far (its own count: it stays said after the last held-back file is gone)
  const blanked = $derived(run.reasons.find((r) => r.reason === 'secret_blanked')?.count ?? 0);
  let busy = $state(false);
  // one press is one send: a second press while the first is on its way does nothing
  const guard: SubmitFunction = ({ cancel }) => {
    if (busy) return cancel();
    busy = true;
    return async ({ result, update }) => {
      await update({ reset: false });
      // "already dealt with": the run is read again (a failed answer does not do it itself), and the screen becomes what it now is
      if (result.type === 'failure' && result.data?.screen === 'moved') await invalidateAll();
      busy = false;
      // the commit went through: the next screen's heading takes the focus (the router puts it back on the page after a form)
      if (result.type === 'success' && result.data?.screen === 'committed') focusHeading();
    };
  };
  // a commit that did not come to anything (the answer was lost and the run is waiting again, or the run went back to waiting while it was being written)
  const commitFailed = $derived(failedCommit || form?.screen === 'committed' || form?.screen === 'commitFailed');
  const line = $derived(commitFailed ? w.check.commitFailed : form?.screen === 'expired' ? w.check.expired : form?.screen === 'moved' ? w.check.moved : form?.screen === 'cancelFailed' ? w.check.cancelFailed : null);
</script>

<svelte:head><title>{w.titles.check}{W.titleSuffix}</title></svelte:head>

<div class="screen">
  <h1 id="import-h" class="title" tabindex="-1">{w.titles.check}</h1>
  <StepsLine step={2} steps={w.steps} label={w.stepsLabel} doneWord={w.stepDone} />

  <section class="panel sum" aria-labelledby="sum-h">
    <h2 id="sum-h" class="sr-only">{w.titles.check}</h2>
    {#if ready > 0}
      <p class="brief-text">{w.check.ready(ready, c)}</p>
    {:else}
      {#if c.same > 0}<p class="brief-text">{w.check.allThere}</p>{/if}
      {#if canRelease}<p class="read">{w.check.heldHint}</p>{:else if c.same === 0}<p class="read">{w.check.nothingToBring}</p>{/if}
    {/if}
    {#if ready > 0}<p class="read">{w.check.willGo(run.place.name)}</p>{/if}
    {#if blanked > 0}<p class="meta" role="status">{w.held.released(blanked)}</p>{/if}
    <p class="meta">{w.check.keptUntil(untilWords(run.expiresAt, zone, now))}</p>
    {#if same > 0}<p class="meta">{w.check.sameTitle(same)}</p>{/if}
  </section>

  {#if out.length}
    <section class="panel" aria-labelledby="out-h">
      <h2 id="out-h" class="section">{w.check.notBrought}</h2>
      <ul class="dots">{#each out as r (r.reason)}<li>{r.text}</li>{/each}</ul>
    </section>
  {/if}

  {#if run.sections.length}
    <section class="panel" aria-labelledby="sec-h">
      <h2 id="sec-h" class="section">{w.check.sections}</h2>
      <p class="meta">{w.check.sectionsNote(run.place.name)}</p>
      <ul class="dots">{#each run.sections as s (s.name)}<li>{w.check.section(s.name, s.count)}</li>{/each}</ul>
    </section>
  {/if}

  <section class="panel" aria-labelledby="links-h">
    <h2 id="links-h" class="section">{w.check.links}</h2>
    <p class="read">{w.check.linksLine(run.links)}</p>
  </section>

  {#if held.length}<ImportHeld items={held} more={heldMore} {form} />{/if}

  <section class="panel go" aria-label={w.check.bringIn(ready)}>
    {#if line}<div class="note note-brick" role="alert"><p>{line}{#if form?.screen === 'expired'}{' '}<a class="textlink textlink-brick" href="/import">{w.ended.again}</a>{/if}</p></div>{/if}
    <div class="actions">
      {#if ready > 0}
        <form method="POST" action="?/commit" use:enhance={guard}>
          <button type="submit" class="btn btn-main" disabled={busy}>{w.check.bringIn(ready)}</button>
        </form>
      {/if}
      <form method="POST" action="?/cancel" use:enhance={guard}>
        <button type="submit" class="btn" disabled={busy}>{w.check.cancel}</button>
      </form>
    </div>
  </section>

  <ImportList id={run.id} counts={c} {show} {items} {nextCursor} />
</div>

<style>
  .screen { display: grid; gap: var(--space-5); max-width: var(--content-max); }
  .screen > .title:focus { outline: none; }
  .sum { display: grid; gap: var(--space-2); }
  .go { display: grid; gap: var(--space-3); }
  @media (max-width: 699.98px) { .actions form, .actions .btn { width: 100%; } }
</style>
