<script lang="ts">
  // Suggest a change (boards Suggest*, SuggestMember*): the page now beside the page with the person's words, why, where from, and what happens next. The words
  // are kept on this device as the person types (web/README rule 5) and go when the suggestion is sent, thrown away, or the person signs out.
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { onMount, tick, untrack } from 'svelte';
  import { dayOf, formatDay, formatTime } from '#lib/dates.ts';
  import { clearDraft, readWords, suggestDraftKey, writeWords } from '#lib/draft.ts';
  import { diffPanels, type Panels, type Row } from '#lib/diffview.ts';
  import { SUGGEST_KEYS, emptySuggest, type SuggestCode, type SuggestValues } from '#lib/suggest.ts';
  import { signInHref } from '#lib/returnto.ts';
  import { W } from '#lib/words.ts';
  import DiffPanel from './DiffPanel.svelte';
  import Field from './Field.svelte';
  import Icon from './Icon.svelte';
  import SuggestNext from './SuggestNext.svelte';
  import { createSender } from './sender.svelte.ts';

  type Data = { from?: { n: number; body: string; reason: string } | null; today: string; mode: 'owner' | 'curator' | 'member'; page: { id: string; title: string; body: string; version: number; updatedAt: string; by: string | null; team: string }; owner: string | null; curators: string[]; token: string };
  type Form = { screen?: string; values?: SuggestValues; errors?: Record<string, SuggestCode>; missing?: number; mode?: string | null; token?: string | null; current?: { version: number; body: string; at: string; who: string | null } | null; base?: number | null; from?: number | null } | null | undefined;
  let { data, form, deviceKey }: { data: Data & { shell: { zone: string } }; form: Form; deviceKey: string } = $props();
  const w = W.suggest;
  const zone = $derived(data.shell.zone);
  // the page as it is now: the page that was read, or the newer one a send found
  // The page as it is now: the page the load read, or the newer one an answer carried, whichever is newer.
  const now = $derived(form?.current && form.current.version > data.page.version ? { version: form.current.version, body: form.current.body, updatedAt: form.current.at, by: form.current.who } : data.page);
  // The version the person began writing on: it goes back with every answer and is kept with the draft, and it is never taken from a newer load. Only the person's own
  // "Keep my words on the new version" moves it.
  let base = $state(untrack(() => form?.base ?? data.page.version));
  $effect(() => {
    if (form?.base) base = form.base;
  });
  const moved = $derived(base !== now.version);
  const back = $derived(`/page/${data.page.id}`);

  // The older version these words began as (History's "Suggest bringing this back"): it goes back with every answer and into the proposal.
  const fromVersion = $derived(form?.from ?? data.from?.n ?? null);
  const first = (): SuggestValues => {
    const v = form?.values;
    // started from an older version of the page: its words, and "Bring back the [date] version" as the reason; the person still sends it
    if (!v && data.from) return { ...emptySuggest(data.from.body, data.today), reason: data.from.reason };
    if (!v) return emptySuggest(data.page.body, data.today);
    // opened with words written elsewhere (a reason, or a whole suggestion): a body left empty is the page's own
    return { ...v, body: form?.mode === 'start' && !v.body ? data.page.body : v.body, sourceDate: v.sourceDate || (form?.mode === 'start' ? data.today : '') };
  };
  let v = $state<SuggestValues>(untrack(first));
  let ready = $state(false);
  let leaving = false;
  let editing = $state(true);
  // The words of a bring back are kept under a key of their own, one for each version, so a draft of the person's own change to this page is never written over by them (or the other way round);
  // the version they began as is kept with them, so Finish later still sends it.
  const key = $derived(suggestDraftKey(deviceKey, fromVersion ? `${data.page.id}:back:${fromVersion}` : data.page.id));
  // (the day of the source starts as today: that is not words of the person's until they change it)
  const dirty = $derived(v.body !== now.body || SUGGEST_KEYS.some((k) => k !== 'body' && v[k].trim() !== '' && !(k === 'sourceDate' && v[k] === data.today)));
  const sender = createSender({
    // what the screen shows is made again from the core after an answer that said no: the screen and the server's check always agree
    refresh: true,
    sent: (path) => /^\/suggestion\/[0-9a-f-]{36}$/i.test(path),
    onSent: () => { leaving = true; clearDraft(localStorage, key); },
    // (the words are here already; what the answer echoes is what was posted, and words typed while it was on its way are newer)
    focus: (d) => focusFor(d as { screen?: string; mode?: string | null; errors?: Record<string, string> } | undefined),
  });
  const screen = $derived(sender.netFailed ? 'unsure' : (form?.screen ?? 'none'));
  const errors = $derived(form?.screen === 'invalid' ? (form.errors ?? {}) : {});
  const retry = $derived(['approve', 'send', 'rebase'].includes(sender.last ?? '') ? (sender.last as string) : ['approve', 'send', 'rebase'].includes(form?.mode ?? '') ? (form?.mode as string) : 'send');
  const token = $derived(form?.token ?? data.token);

  onMount(() => {
    // with script, a draft kept on this device wins over the page's own words; the words of a post that came back win over both
    if (!form?.values) {
      const d = readWords(localStorage, key, [...SUGGEST_KEYS, 'base'] as const);
      // (drafts kept before a bring back existed have no version in them)
      const began = readWords(localStorage, key, ['from'] as const)?.from ?? '';
      // a draft of a bring back is the person's own words only for the version they came here for (another version is a new start)
      if (d && (!data.from || began === String(data.from.n))) {
        v = { body: d.body || data.page.body, reason: d.reason, sourceText: d.sourceText, sourceDate: d.sourceDate, sourceLink: d.sourceLink, reviewBy: d.reviewBy };
        if (/^\d{1,9}$/.test(d.base)) base = Number(d.base);
      }
    }
    editing = v.body === now.body;
    ready = true;
  });
  // Written as the person types, cleared when nothing is left to keep. The page's own words are not kept: they are the page's.
  $effect(() => {
    if (!ready || leaving) return;
    const words = { ...v };
    if (dirty) writeWords(localStorage, key, { ...words, body: words.body === now.body ? '' : words.body, base: String(base), from: String(fromVersion ?? '') });
    else clearDraft(localStorage, key);
  });

  const unchanged = $derived(v.body === now.body);
  const plain = (text: string): Row[] => text.split('\n').map((s) => ({ kind: 'same', segs: [{ text: s, mark: false }] }));
  const panels = $derived<Panels | null>(unchanged ? { left: plain(now.body), right: plain(v.body), removed: 0, added: 0 } : diffPanels(now.body, v.body));
  const tooBig = $derived(!unchanged && panels === null);

  async function focusFor(d: { screen?: string; mode?: string | null; errors?: Record<string, string> } | undefined): Promise<void> {
    const s = d?.screen;
    // after "Keep my words on the new version": back to the words
    if (s === 'none' && d?.mode === 'rebase') {
      await tick();
      (document.getElementById('f-body') ?? document.getElementById('f-reason'))?.focus();
      return;
    }
    const id = s === 'invalid' ? (d?.errors && 'changes' in d.errors ? 'changes-h' : 'missing-h') : s === 'moved' ? 'moved-h' : s === 'failed' ? 'failed-h' : s === 'refused' ? 'refused-h' : s === 'signedout' ? 'signedout-h' : s === 'unsure' ? 'unsure-h' : s === 'gone' ? 'gone-h' : null;
    await tick();
    const el = id ? document.getElementById(id) : null;
    if (el) el.focus();
    else if (s === 'invalid') document.getElementById(d?.errors?.body ? 'f-body' : d?.errors?.reason ? 'f-reason' : d?.errors?.sourceText ? 'f-source' : d?.errors?.sourceDate ? 'f-source-date' : d?.errors?.sourceLink ? 'f-source-link' : 'f-review-by')?.focus();
  }
  const throwAway = (): void => { leaving = true; clearDraft(localStorage, key); };
  const err = (k: 'body' | 'reason' | 'sourceText' | 'sourceDate' | 'sourceLink' | 'reviewBy'): string => (errors[k] ? w.errors[k][errors[k] as SuggestCode] : '');
  const missingTitle = $derived(form?.screen === 'invalid' && (form.missing ?? 0) > 0 ? ((form.missing ?? 0) === 1 ? W.newPage.missing.one : W.newPage.missing.two) : null);
  const other = $derived('other' in errors && errors.other ? w.errors.other : 'reviewer' in errors && errors.reviewer ? w.nobodyDecides : '');
</script>

<svelte:head><title>{w.title}{W.titleSuffix}</title></svelte:head>

<div class="suggest">
  <a class="back" href={back}><Icon name="back" size={20} /><bdi>{data.page.title}</bdi></a>
  <form method="POST" action="?/stay" use:enhance={sender.submit} data-ready={ready ? '' : undefined} novalidate>
    <input type="hidden" name="token" value={token} />
    <input type="hidden" name="base_version" value={base} />
    {#if fromVersion}<input type="hidden" name="brought_back_from" value={fromVersion} />{/if}
    <!-- the form's first button (Enter presses it): hidden, and it sends nothing -->
    <button type="submit" class="default-btn" formaction="?/stay" tabindex="-1" aria-hidden="true" disabled={sender.busy}></button>
    <header class="head">
      <h1 class="title">{w.title}</h1>
      <p class="meta">{w.sub}</p>
    </header>

    {#if missingTitle}
      <section class="note note-brick" aria-labelledby="missing-h"><strong id="missing-h" tabindex="-1">{missingTitle}</strong><p>{w.missingBody}</p></section>
    {/if}
    {#if form?.screen === 'invalid' && errors.changes}
      <section class="note note-brick" aria-labelledby="changes-h"><strong id="changes-h" tabindex="-1">{w.noChange}</strong></section>
    {/if}
    {#if moved}
      <section class="note note-amber" aria-labelledby="moved-h">
        <strong id="moved-h" tabindex="-1">{w.movedTitle}</strong>
        <p>{w.movedBody(now.by ?? W.edit.someone, formatTime(now.updatedAt, zone))}</p>
        <button type="submit" class="btn" formaction="?/rebase" name="shown" value={now.version} disabled={sender.busy}>{w.rebase}</button>
      </section>
    {/if}
    {#if screen === 'failed'}
      <section class="note note-brick" aria-labelledby="failed-h">
        <strong id="failed-h" tabindex="-1">{w.failedTitle}</strong>
        <p>{w.failedBody}</p>
        <button type="submit" class="btn" formaction={`?/${retry}`} name={retry === 'rebase' ? 'shown' : undefined} value={retry === 'rebase' ? now.version : undefined} disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.tryAgain}</button>
      </section>
    {/if}
    {#if screen === 'unsure'}
      {@const m = w.maybeBody()}
      <section class="note note-brick" aria-labelledby="unsure-h">
        <strong id="unsure-h" tabindex="-1">{w.maybeTitle}</strong>
        <p>{m.before}<a href="/">{m.link}</a>{m.after}</p>
      </section>
    {/if}
    {#if screen === 'gone'}
      <section class="note note-brick" aria-labelledby="gone-h"><strong id="gone-h" tabindex="-1">{w.goneTitle}</strong><p>{w.goneBody}</p></section>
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
    {#if other}<p class="alert" role="alert">{other}</p>{/if}

    <div class="two">
      {#if tooBig}
        <section class="panel" aria-labelledby="now-h"><h2 id="now-h" class="small-head">{w.now}</h2><p class="read">{W.review.tooLarge}</p><p class="meta">{w.version(formatDay(dayOf(now.updatedAt, zone)))}</p></section>
      {:else if panels}
        <DiffPanel rows={panels.left} heading={w.now} id="now-h" tail={w.version(formatDay(dayOf(now.updatedAt, zone)))} />
      {/if}
      <section class="panel with" aria-labelledby="with-h">
        <h2 id="with-h" class="small-head">{w.with}</h2>
        {#if editing || !ready || !panels}
          <textarea id="f-body" name="body" rows="12" class="input read" bind:value={v.body} aria-labelledby="with-h" aria-invalid={err('body') ? 'true' : undefined} spellcheck="true"></textarea>
          {#if err('body')}<p class="wrong">{err('body')}</p>{/if}
        {:else}
          <input type="hidden" name="body" value={v.body} />
          <div class="text read">{#each panels.right as r, i (i)}{#if r.kind === 'gap'}<p class="gap" aria-hidden="true">&hellip;</p>{:else}<p class={r.kind}>{#each r.segs as s, k (k)}{#if s.mark}<ins><span class="sr-only">{W.review.added}</span>{s.text}</ins>{:else}{s.text}{/if}{/each}</p>{/if}{/each}</div>
          <button type="button" class="btn" onclick={() => { editing = true; void tick().then(() => document.getElementById('f-body')?.focus()); }}>{w.keepEditing}</button>
        {/if}
      </section>
    </div>

    <div class="fields">
      <Field id="f-reason" name="reason" label={w.why} multiline rows={4} error={err('reason')} bind:value={v.reason} />
      <div class="two">
        <Field id="f-source" name="source_text" label={w.from} hint={w.fromHint} error={err('sourceText')} bind:value={v.sourceText} />
        <Field id="f-source-date" name="source_date" type="date" label={W.edit.fields.sourceDate} hint={W.edit.hints.sourceDate} error={err('sourceDate')} bind:value={v.sourceDate} />
      </div>
      <div class="two">
        <Field id="f-source-link" name="source_link" type="url" autocomplete="url" label={W.edit.fields.sourceLink} error={err('sourceLink')} bind:value={v.sourceLink} />
        <Field id="f-review-by" name="review_by" type="date" label={W.edit.fields.reviewBy} hint={W.edit.hints.reviewBy} error={err('reviewBy')} bind:value={v.reviewBy} />
      </div>
    </div>

    <SuggestNext mode={data.mode} team={data.page.team} owner={data.owner} curators={data.curators} />

    <div class="actions">
      {#if data.mode !== 'member'}
        <button type="submit" class="btn btn-main" formaction="?/approve" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.approveNow}</button>
      {/if}
      {#if data.mode === 'curator'}
        <button type="submit" class="btn" formaction="?/send" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.sendTo(data.owner ?? 'the owner')}</button>
      {:else if data.mode === 'member'}
        <button type="submit" class="btn btn-main" formaction="?/send" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.send}</button>
      {/if}
      <a class="btn" href={back}>{w.later}</a>
      <a class="textlink" href={back} onclick={throwAway}>{w.throwAway}</a>
    </div>
    <p class="meta draft" role="status">{#if ready && dirty}{w.notSent}{/if}</p>
  </form>
</div>

<style>
  .suggest { max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); text-decoration: none; margin-top: calc(var(--space-2) * -1); }
  form { display: grid; gap: var(--space-5); }
  .head { display: grid; gap: var(--space-2); }
  .two { display: grid; gap: var(--space-4); align-items: start; }
  @media (min-width: 700px) { .two { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .fields, .with { display: grid; gap: var(--space-4); align-content: start; min-width: 0; }
  .fields { max-width: var(--form-max); }
  .fields .two { max-width: none; }
  .with .btn { justify-self: start; }
  .input { width: 100%; min-width: 0; min-height: calc(var(--field) * 5); padding: var(--space-3) var(--space-4); color: var(--text); background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner); resize: vertical; }
  .input[aria-invalid='true'] { border-color: var(--brick); border-width: var(--stroke); }
  .wrong { font: 700 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--brick); }
  .text { display: grid; gap: var(--space-2); overflow-wrap: anywhere; }
  .text p { white-space: pre-wrap; min-height: 1lh; margin: 0; }
  .gap { color: var(--text-quiet); }
  ins { text-decoration: underline; text-decoration-thickness: var(--stroke); text-underline-offset: var(--focus-width); font-weight: 600; background: var(--lake-tint); color: var(--lake-on-tint); border-radius: var(--nudge); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-4); align-items: center; }
  @media (max-width: 699.98px) { .actions .btn { width: 100%; } }
  .draft { min-height: var(--lh-meta); }
  .note-brick > p, .note-amber > p { color: var(--text); }
  .alert { padding: var(--space-3) var(--space-4); font: 700 var(--t-app)/var(--lh-app) var(--font-app); color: var(--brick); background: var(--brick-tint); border: var(--hairline) solid var(--brick-border); border-radius: var(--corner); }
  .default-btn { display: none; }
  strong[tabindex='-1']:focus { outline: none; }
  strong[tabindex='-1']:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
