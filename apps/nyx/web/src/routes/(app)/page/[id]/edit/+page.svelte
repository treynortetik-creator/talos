<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { onMount, tick, untrack } from 'svelte';
  import type { SubmitFunction } from '$app/forms';
  import { dayOf, formatDayTime, formatTime } from '#lib/dates.ts';
  import { clearDraft, draftKey, readDraft, writeDraft } from '#lib/draft.ts';
  import { changedFields, valuesOf, type EditValues } from '#lib/pageform.ts';
  import { isNetworkFailure } from '#lib/network.ts';
  import { signInHref } from '#lib/returnto.ts';
  import { UNREACHABLE } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  import Field from '#lib/ui/Field.svelte';

  let { data, form } = $props();
  const w = W.edit;
  const zone = $derived(data.shell.zone);
  const saved = $derived(valuesOf(data.page));

  // The words in the boxes. They start from the page, or from what a post that came back (no script) or the last answer (script) says they are;
  // with script, a draft kept on this device wins over the page.
  let v = $state<EditValues>(untrack(() => ({ ...(form?.values ?? valuesOf(data.page)) })));
  let base = $state<number>(untrack(() => form?.baseVersion ?? data.page.version));
  let startedAt = $state<string>(untrack(() => form?.startedAt ?? data.openedAt));
  let ready = $state(false);
  let leaving = false;
  // The browser could not reach Nyx at all (offline, or the edge answered with something that is not ours): the same note as a failed save, drawn here, with the words kept.
  let netFailed = $state(false);
  const key = $derived(draftKey(data.deviceKey, data.page.id));
  const dirty = $derived(changedFields(saved, v).length > 0);

  const screen = $derived(netFailed ? 'failed' : (form?.screen ?? 'none'));
  const conflict = $derived(form?.screen === 'conflict' ? form.conflict : null);
  const errors = $derived(form?.screen === 'invalid' ? form.errors : {});

  onMount(() => {
    if (!form?.values) {
      const d = readDraft(localStorage, key);
      if (d) {
        v = d.values;
        base = d.base;
        startedAt = d.startedAt;
      }
    }
    ready = true;
  });

  // Written as the person types, cleared when the words are the saved page's again (nothing left to keep).
  $effect(() => {
    if (!ready || leaving) return;
    const words = { ...v };
    const b = base;
    const s = startedAt;
    if (changedFields(saved, words).length) writeDraft(localStorage, key, { base: b, startedAt: s, values: words });
    else clearDraft(localStorage, key);
  });

  const since = (iso: string): string => (dayOf(iso, zone) === dayOf(new Date().toISOString(), zone) ? formatTime(iso, zone) : formatDayTime(iso, zone));

  const FIELD_ID = { title: 'f-title', oneLine: 'f-one', body: 'f-body', sourceText: 'f-source', sourceLink: 'f-source-link', sourceDate: 'f-source-date', reviewBy: 'f-review', other: 'f-title' } as const;
  const ORDER = ['title', 'oneLine', 'body', 'sourceText', 'sourceLink', 'sourceDate', 'reviewBy', 'other'] as const;

  /** Where the focus goes once an answer has been drawn: what says what happened, or the words to put right. */
  async function focusFor(data: { screen?: string; errors?: Record<string, string> } | undefined): Promise<void> {
    await tick();
    const id =
      data?.screen === 'discard' ? 'discard-h'
      : data?.screen === 'conflict' ? 'conflict-h'
      : data?.screen === 'failed' ? 'failed-h'
      : data?.screen === 'signedout' ? 'signedout-h'
      : data?.screen === 'invalid' ? FIELD_ID[ORDER.find((k) => data.errors?.[k]) ?? 'other']
      : data?.screen === 'merged' ? 'f-body'
      : data?.screen === 'none' ? 'discard-btn'
      : null;
    if (id) document.getElementById(id)?.focus();
  }

  const submit: SubmitFunction = () => {
    netFailed = false;
    return async ({ result, update }) => {
      // (a fetch that threw has been through hooks.client.ts: a network failure arrives there as the message UNREACHABLE)
      if (result.type === 'error' && (isNetworkFailure(result.error) || result.error?.message === UNREACHABLE)) {
        // the network is gone: nothing is replaced, nothing is lost, and the draft stays. (An error of the server's own, such as a page that is gone, is drawn by update().)
        netFailed = true;
        await tick();
        document.getElementById('failed-h')?.focus();
        return;
      }
      if (result.type === 'redirect') {
        // Only the page's own address means a save went through, or a discard was confirmed. A redirect anywhere else (to sign in) keeps the draft.
        if (new URL(result.location, location.href).pathname === `/page/${data.page.id}`) {
          leaving = true;
          clearDraft(localStorage, key);
        }
      } else if (result.type === 'success' || result.type === 'failure') {
        const d = result.data as { values?: EditValues; baseVersion?: number; startedAt?: string } | undefined;
        if (d?.values) {
          v = d.values;
          base = d.baseVersion ?? base;
          startedAt = d.startedAt ?? startedAt;
        }
      }
      await update({ reset: false });
      if (result.type === 'success' || result.type === 'failure') await focusFor(result.data as { screen?: string; errors?: Record<string, string> });
    };
  };

  const MAX: Record<keyof typeof W.edit.errorNames, number> = { title: w.maxChars.title, oneLine: w.maxChars.oneLine, body: w.maxChars.body, sourceText: w.maxChars.sourceText, sourceLink: 4_000, sourceDate: 10, reviewBy: 10 };
  const errorWords = (k: keyof typeof W.edit.errorNames): string => {
    const code = errors[k];
    if (!code) return '';
    return code === 'required' ? w.errors.required(w.errorNames[k]) : code === 'too_long' ? w.errors.too_long(MAX[k]) : w.errors.bad_format(w.errorChecks[k]);
  };
  const otherError = $derived('other' in errors && errors.other ? w.errors.other : '');
</script>

<svelte:head><title>{conflict ? w.conflictTitle : w.title}{W.titleSuffix}</title></svelte:head>

<div class="edit">
  <form id="edit" method="POST" action="?/save" use:enhance={submit} data-ready={ready ? '' : undefined} novalidate>
    <input type="hidden" name="base_version" value={base} />
    <input type="hidden" name="started_at" value={startedAt} />
    <input type="hidden" name="had_review" value={data.page.review ? '1' : ''} />
    {#if conflict}<input type="hidden" name="current_version" value={conflict.version} />{/if}

    {#if conflict}
      <h1 id="conflict-h" class="title" tabindex="-1">{w.conflictTitle}</h1>
      <p class="read">{w.conflictBody(conflict.who ?? w.someone, since(conflict.at))}</p>
      <div class="two">
        <section class="panel passage" aria-labelledby="c-saved">
          <h2 id="c-saved" class="small-head">{w.conflictSaved(since(conflict.at), conflict.who ?? w.someone)}</h2>
          <p class="brief-text"><strong><bdi>{conflict.saved.title}</bdi></strong></p>
          <p class="words">{conflict.saved.body}</p>
        </section>
        <section class="panel passage" aria-labelledby="c-mine">
          <h2 id="c-mine" class="small-head">{w.conflictMine}</h2>
          <p class="brief-text"><strong><bdi>{v.title}</bdi></strong></p>
          <p class="words">{v.body}</p>
        </section>
      </div>
      <div class="actions">
        <button type="submit" class="btn btn-main" formaction="?/both">{w.both}</button>
        <button type="submit" class="btn" formaction="?/keepMine">{w.keepMine}</button>
        <button type="submit" class="btn" formaction="?/discard">{w.keepSaved}</button>
      </div>
      <p class="meta">{w.stays}</p>
    {:else}
      <h1 class="title">{w.title}</h1>
      <p class="read">{w.sub}</p>
      {#if screen === 'failed'}
        <section class="note note-brick" aria-labelledby="failed-h">
          <strong id="failed-h" tabindex="-1">{w.failedTitle}</strong>
          <p>{w.failedBody}</p>
          <button type="submit" class="btn">{w.tryAgain}</button>
        </section>
      {/if}
      {#if screen === 'signedout'}
        <section class="note note-brick" aria-labelledby="signedout-h">
          <strong id="signedout-h" tabindex="-1">{W.signedOut}</strong>
          <p>{w.notSaved}</p>
          <a class="btn" href={signInHref(page.url.pathname, page.url.search)} data-sveltekit-reload>{W.signIn.title}</a>
        </section>
      {/if}
      {#if otherError}<p class="alert" role="alert">{otherError}</p>{/if}
    {/if}

    <div class="fields" hidden={!!conflict}>
      <Field id="f-title" name="title" label={w.fields.title} error={errorWords('title')} bind:value={v.title} />
      <Field id="f-one" name="one_line" label={w.fields.oneLine} hint={w.hints.oneLine} error={errorWords('oneLine')} bind:value={v.oneLine} />
      <Field id="f-body" name="body" label={w.fields.body} multiline error={errorWords('body')} bind:value={v.body} />
      <Field id="f-source" name="source_text" label={w.fields.source} hint={w.hints.source} error={errorWords('sourceText')} bind:value={v.sourceText} />
      <Field id="f-source-link" name="source_link" type="url" autocomplete="url" label={w.fields.sourceLink} error={errorWords('sourceLink')} bind:value={v.sourceLink} />
      <Field id="f-source-date" name="source_date" type="date" label={w.fields.sourceDate} hint={w.hints.sourceDate} error={errorWords('sourceDate')} bind:value={v.sourceDate} />
      <Field id="f-review" name="review_by" type="date" label={w.fields.reviewBy} hint={w.hints.reviewBy} error={errorWords('reviewBy')} bind:value={v.reviewBy} />
    </div>

    {#if !conflict}
      {#if screen === 'discard'}
        <section class="panel confirm" aria-labelledby="discard-h">
          <h2 id="discard-h" class="section" tabindex="-1">{w.discardTitle}</h2>
          <p>{w.discardBody(form?.screen === 'discard' ? form.what : '', since(startedAt))}</p>
          <div class="actions">
            <button type="submit" class="btn btn-main" formaction="?/keep">{w.keepEditing}</button>
            <button type="submit" class="btn btn-danger" formaction="?/confirmDiscard">{w.discard}</button>
          </div>
        </section>
      {:else}
        <div class="actions">
          <button type="submit" class="btn btn-main">{w.save}</button>
          <button type="submit" id="discard-btn" class="btn" formaction="?/discard">{w.discard}</button>
        </div>
        <p class="meta draft" role="status">{#if ready && dirty}{w.notSaved}{/if}</p>
      {/if}
    {/if}
  </form>
</div>

<style>
  .edit { max-width: var(--form-max); }
  form { display: grid; gap: var(--space-5); }
  .fields { display: grid; gap: var(--space-5); }
  .fields[hidden] { display: none; }
  .read { max-width: var(--measure-text); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: center; }
  @media (max-width: 699.98px) { .actions .btn { width: 100%; } }
  .draft { min-height: var(--lh-meta); }
  .note-brick { background: var(--brick-tint); border-color: var(--brick-border); color: var(--brick); }
  .note-brick > p { color: var(--text); }
  .alert { padding: var(--space-3) var(--space-4); font: 700 var(--t-app)/var(--lh-app) var(--font-app); color: var(--brick); background: var(--brick-tint); border: var(--hairline) solid var(--brick-border); border-radius: var(--corner); }
  .btn-danger { color: var(--brick); border-color: var(--brick); }
  .btn-danger:hover { background: var(--brick-tint); color: var(--brick); }
  .confirm { display: grid; gap: var(--space-3); }
  .two { display: grid; gap: var(--space-4); }
  @media (min-width: 700px) { .two { grid-template-columns: 1fr 1fr; } }
  .passage { display: grid; gap: var(--space-2); align-content: start; min-width: 0; }
  .words { font: 400 var(--t-brief)/var(--lh-brief) var(--font-read); white-space: pre-wrap; }
  #conflict-h:focus, #discard-h:focus, #failed-h:focus, #signedout-h:focus { outline: none; }
  #conflict-h:focus-visible, #discard-h:focus-visible, #failed-h:focus-visible, #signedout-h:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
