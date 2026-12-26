<script lang="ts">
  // The new shared page (boards PageNew*): the editor's fields and "Who it belongs to". A curator publishes, or asks another curator first; anyone else suggests it.
  // The words are kept on this device as the person types (web/README rule 5) and go when the page is sent, thrown away, or the person signs out.
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { onMount, tick, untrack } from 'svelte';
  import type { SubmitFunction } from '$app/forms';
  import { clearDraft, newDraftKey, readNewDraft, writeNewDraft } from '#lib/draft.ts';
  import { NEW_KEYS, emptyNew, isMode, missingNote, newErrorWords, type NewValues, type SendMode } from '#lib/newpage.ts';
  import { isNetworkFailure } from '#lib/network.ts';
  import { signInHref } from '#lib/returnto.ts';
  import { UNREACHABLE } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  import Field from './Field.svelte';
  import Icon from './Icon.svelte';

  type Data = { kind: 'team' | 'company'; name: string; canPublish: boolean; canAsk: boolean; sections: string[]; deviceKey: string; token: string };
  type Form = { screen?: string; values?: NewValues; errors?: Record<string, 'required' | 'too_long' | 'bad_format'>; missing?: number; mode?: string | null; token?: string | null } | null | undefined;
  let { data, form }: { data: Data; form: Form } = $props();
  const w = W.newPage;
  const kind = $derived(data.kind);
  const back = $derived(`/${kind}`);
  const mine = $derived(data.canPublish);

  let v = $state<NewValues>(untrack(() => ({ ...(form?.values ?? emptyNew()) })));
  let ready = $state(false);
  let leaving = false;
  // One send is made from one press: a second press while the first is on its way does nothing (and the buttons say so).
  let busy = $state(false);
  // The action the person pressed last, for [Try sending again] (with scripts off the answer carries it: form.mode).
  let last = $state<SendMode | null>(null);
  // The browser lost the answer (the request may have gone out, and the server may have acted on it): "may have been sent", with the words kept. A send is
  // offered again only when the server answered and said nothing was sent.
  let netFailed = $state(false);
  const key = $derived(newDraftKey(data.deviceKey, kind));
  const dirty = $derived(NEW_KEYS.some((k) => v[k].trim() !== ''));
  const screen = $derived(netFailed ? 'unsure' : (form?.screen ?? 'none'));
  const errors = $derived(form?.screen === 'invalid' ? (form.errors ?? {}) : {});
  const note = $derived(form?.screen === 'invalid' ? missingNote(kind, form.missing ?? 0) : null);
  const otherError = $derived('other' in errors && errors.other ? W.edit.errors.other : 'reviewer' in errors && errors.reviewer ? w.nobodyDecides : '');
  const defaultMode: SendMode = 'suggest';
  const retryMode = $derived<SendMode>(last ?? (isMode(form?.mode) ? form.mode : defaultMode));
  // a one-use token: with scripts off, a second post of the same form is not sent again
  const token = $derived(form?.token ?? data.token);


  onMount(() => {
    // with script, a draft kept on this device wins over an empty form; the words of a post that came back win over both
    if (!form?.values) {
      const d = readNewDraft(localStorage, key);
      if (d) v = d;
    }
    ready = true;
  });

  // Written as the person types, cleared when nothing is left to keep.
  $effect(() => {
    if (!ready || leaving) return;
    const words = { ...v };
    if (NEW_KEYS.some((k) => words[k].trim() !== '')) writeNewDraft(localStorage, key, words);
    else clearDraft(localStorage, key);
  });

  const SENT = $derived(new RegExp(`^(/page/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|/${kind})$`, 'i'));
  const ID = { title: 'f-title', oneLine: 'f-one', body: 'f-body', sourceText: 'f-source', sourceDate: 'f-source-date', section: 'f-section', sourceLink: 'f-source-link', reviewBy: 'f-review-by', other: 'f-title' } as const;
  const ORDER = ['title', 'oneLine', 'body', 'sourceText', 'sourceDate', 'sourceLink', 'reviewBy', 'section', 'other'] as const;

  /** Where the focus goes once an answer has been drawn: what says what happened, or the first words to put right. */
  async function focusFor(d: { screen?: string; errors?: Record<string, string> } | undefined): Promise<void> {
    await tick();
    const id = d?.screen === 'invalid' ? 'missing-h' : d?.screen === 'failed' ? 'failed-h' : d?.screen === 'refused' ? 'refused-h' : d?.screen === 'signedout' ? 'signedout-h' : d?.screen === 'unsure' ? 'unsure-h' : d?.screen === 'gone' || d?.screen === 'noteam' ? 'gone-h' : null;
    const el = id ? document.getElementById(id) : null;
    if (el) el.focus();
    else if (d?.screen === 'invalid') document.getElementById(ID[ORDER.find((k) => d.errors?.[k]) ?? 'other'])?.focus();
  }

  const submit: SubmitFunction = ({ action, cancel }) => {
    if (busy) return cancel();
    busy = true;
    netFailed = false;
    const wanted = action.search.slice(2);
    if (isMode(wanted)) last = wanted;
    return async ({ result, update }) => {
      if (result.type !== 'redirect') busy = false;
      if (result.type === 'error' && (isNetworkFailure(result.error) || result.error?.message === UNREACHABLE)) {
        netFailed = true;
        await tick();
        document.getElementById('unsure-h')?.focus();
        return;
      }
      // The draft goes only when it was sent: a redirect to the new page, or to the list (which carries the note that it was sent). Anything else keeps it.
      if (result.type === 'redirect' && SENT.test(new URL(result.location, location.href).pathname.replace(/\/$/, ''))) {
        leaving = true;
        clearDraft(localStorage, key);
      } else if (result.type === 'failure') {
        const d = result.data as { values?: NewValues } | undefined;
        if (d?.values) v = d.values;
      }
      await update({ reset: false });
      if (result.type === 'failure') await focusFor(result.data as { screen?: string; errors?: Record<string, string> });
    };
  };

  const throwAway = (): void => {
    leaving = true;
    clearDraft(localStorage, key);
  };
  const err = (k: Exclude<(typeof ORDER)[number], 'other'>): string => newErrorWords(k, errors[k]);
</script>

<svelte:head><title>{w.title(kind)}{W.titleSuffix}</title></svelte:head>

<div class="new">
  <a class="back" href={back}><Icon name="back" size={20} />{W.back(kind)}</a>
  <form method="POST" action="?/stay" use:enhance={submit} data-ready={ready ? '' : undefined} novalidate>
    <input type="hidden" name="token" value={token} />
    <!-- the form's first button (Enter presses it): hidden, and it sends nothing -->
    <button type="submit" class="default-btn" formaction="?/stay" tabindex="-1" aria-hidden="true" disabled={busy}></button>
    <header class="head">
      <h1 class="title">{w.title(kind)}</h1>
      <p class="meta">{w.sub(data.name)}</p>
    </header>

    {#if note}
      <section class="note note-brick" aria-labelledby="missing-h">
        <strong id="missing-h" tabindex="-1">{note.title}</strong>
        <p>{note.body}</p>
      </section>
    {/if}
    {#if screen === 'failed'}
      <section class="note note-brick" aria-labelledby="failed-h">
        <strong id="failed-h" tabindex="-1">{w.failedTitle}</strong>
        <p>{w.failedBody}</p>
        <button type="submit" class="btn" formaction={`?/${retryMode}`} disabled={busy} aria-busy={busy ? 'true' : undefined}>{w.tryAgain}</button>
      </section>
    {/if}
    {#if screen === 'unsure'}
      {@const m = w.maybeBody(kind)}
      <section class="note note-brick" aria-labelledby="unsure-h">
        <strong id="unsure-h" tabindex="-1">{w.maybeTitle}</strong>
        <p>{m.before}<a href={back}>{m.link}</a>{m.after}</p>
      </section>
    {/if}
    {#if screen === 'gone' || screen === 'noteam'}
      <section class="note note-brick" aria-labelledby="gone-h">
        <strong id="gone-h" tabindex="-1">{screen === 'noteam' ? W.team.noTeamTitle : w.goneTitle}</strong>
        <p>{w.goneBody}</p>
      </section>
    {/if}
    {#if screen === 'refused'}
      <section class="note note-brick" aria-labelledby="refused-h"><strong id="refused-h" tabindex="-1">{w.refused}</strong></section>
    {/if}
    {#if screen === 'signedout'}
      <section class="note note-brick" aria-labelledby="signedout-h">
        <strong id="signedout-h" tabindex="-1">{W.signedOut}</strong>
        <p>{w.notSent}</p>
        <a class="btn" href={signInHref(page.url.pathname, page.url.search)} data-sveltekit-reload>{W.signIn.title}</a>
      </section>
    {/if}
    {#if otherError}<p class="alert" role="alert">{otherError}</p>{/if}

    <div class="fields">
      <Field id="f-title" name="title" label={W.edit.fields.title} error={err('title')} bind:value={v.title} />
      <Field id="f-one" name="one_line" label={W.edit.fields.oneLine} hint={W.edit.hints.oneLine} error={err('oneLine')} bind:value={v.oneLine} />
      <Field id="f-body" name="body" label={W.edit.fields.body} multiline error={err('body')} bind:value={v.body} />
      <div class="three">
        <Field id="f-source" name="source_text" label={W.edit.fields.source} hint={W.edit.hints.source} error={err('sourceText')} bind:value={v.sourceText} />
        <Field id="f-source-date" name="source_date" type="date" label={W.edit.fields.sourceDate} hint={W.edit.hints.sourceDate} error={err('sourceDate')} bind:value={v.sourceDate} />
        <Field id="f-section" name="section" label={w.section} hint={w.sectionHint} error={err('section')} list="sections" bind:value={v.section} />
      </div>
      <div class="three">
        <Field id="f-source-link" name="source_link" type="url" autocomplete="url" label={W.edit.fields.sourceLink} error={err('sourceLink')} bind:value={v.sourceLink} />
        <Field id="f-review-by" name="review_by" type="date" label={W.edit.fields.reviewBy} hint={W.edit.hints.reviewBy} error={err('reviewBy')} bind:value={v.reviewBy} />
      </div>
      <datalist id="sections">{#each data.sections as s (s)}<option value={s}></option>{/each}</datalist>
    </div>

    <section class="panel belongs" aria-labelledby="belongs-h">
      <h2 id="belongs-h" class="section">{w.belongsTitle}</h2>
      <p>{mine ? w.belongsCurator(data.name) : w.belongsMember(data.name)}</p>
    </section>

    <div class="actions">
      {#if mine}
        <button type="submit" class="btn btn-main" formaction="?/publish" disabled={busy} aria-busy={busy ? 'true' : undefined}>{w.publish(kind)}</button>
        {#if data.canAsk}<button type="submit" class="btn" formaction="?/ask" disabled={busy} aria-busy={busy ? 'true' : undefined}>{w.askCurator}</button>{/if}
      {:else}
        <button type="submit" class="btn btn-main" formaction="?/suggest" disabled={busy} aria-busy={busy ? 'true' : undefined}>{w.suggest}</button>
      {/if}
      <a class="textlink" href={back} onclick={throwAway}>{w.throwAway}</a>
    </div>
    <p class="meta draft" role="status">{#if ready && dirty}{w.notSent}{/if}</p>
  </form>
</div>

<style>
  .new { max-width: var(--form-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); text-decoration: none; margin-top: calc(var(--space-2) * -1); }
  form { display: grid; gap: var(--space-5); }
  .head { display: grid; gap: var(--space-2); }
  .fields { display: grid; gap: var(--space-5); }
  .three { display: grid; gap: var(--space-5); align-items: start; }
  @media (min-width: 700px) { .three { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-4); } }
  .belongs { display: grid; gap: var(--space-2); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-4); align-items: center; }
  @media (max-width: 699.98px) { .actions .btn { width: 100%; } }
  .draft { min-height: var(--lh-meta); }
  .note-brick > p { color: var(--text); }
  .alert { padding: var(--space-3) var(--space-4); font: 700 var(--t-app)/var(--lh-app) var(--font-app); color: var(--brick); background: var(--brick-tint); border: var(--hairline) solid var(--brick-border); border-radius: var(--corner); }
  .default-btn { display: none; }
  #missing-h:focus, #failed-h:focus, #refused-h:focus, #signedout-h:focus, #unsure-h:focus, #gone-h:focus { outline: none; }
  #missing-h:focus-visible, #failed-h:focus-visible, #refused-h:focus-visible, #signedout-h:focus-visible, #unsure-h:focus-visible, #gone-h:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
