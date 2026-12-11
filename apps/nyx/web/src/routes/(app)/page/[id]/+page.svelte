<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { navigating } from '$app/state';
  import type { SubmitFunction } from '$app/forms';
  import { dayOf, formatDayTime, formatTime } from '#lib/dates.ts';
  import { clearDraft, draftKey } from '#lib/draft.ts';
  import { pageView } from '#lib/pageview.ts';
  import { ui } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  import Icon from '#lib/ui/Icon.svelte';
  import PlaceMark from '#lib/ui/PlaceMark.svelte';
  import Ref from '#lib/ui/Ref.svelte';
  import Rich from '#lib/ui/Rich.svelte';

  let { data, form } = $props();
  const p = $derived(data.page);
  const v = $derived(pageView(p, data.shell.zone, data.justSaved, data.shell.team !== ''));
  const backHref = $derived(p.place === 'mine' ? '/' : p.place === 'team' ? '/team' : '/company');
  // Coming back from the editor (or landing on a page that was just saved) the focus goes to what says what happened: the saved note, else the title.
  // The router moves the focus to whatever has `autofocus` once it has finished moving; `navigating` still says where the person came from while this page is made.
  const canDelete = $derived(p.place === 'mine' && p.can.edit);
  const since = (iso: string): string => (dayOf(iso, data.shell.zone) === dayOf(new Date().toISOString(), data.shell.zone) ? formatTime(iso, data.shell.zone) : formatDayTime(iso, data.shell.zone));

  // after "Delete this page": the question, or what went wrong, is what the focus goes to
  const delSubmit: SubmitFunction = () => async ({ result, update }) => {
    // the page is gone: a draft of an edit of it is no use to anyone, and does not stay on this device
    if (result.type === 'redirect') clearDraft(localStorage, draftKey(data.deviceKey, p.id));
    await update({ reset: false, invalidateAll: result.type === 'failure' });
    if (result.type === 'success' || result.type === 'failure') {
      await tick();
      document.getElementById(result.type === 'success' ? 'delete-h' : 'delete-note-h')?.focus();
    }
  };

  const fromEditor = untrack(() => navigating.from?.url.pathname.endsWith('/edit') === true);
</script>

<svelte:head><title>{v.title}{W.titleSuffix}</title></svelte:head>

<svelte:boundary onerror={() => (ui.status = W.wentWrong)}>
<article class="page">
  <a class="back" href={backHref}><Icon name="back" size={20} />{W.back(p.place)}</a>

  {#if v.saved || data.justRestored}
    <section class="note note-blue saved" aria-labelledby="saved-h" role="status">
      <!-- svelte-ignore a11y_autofocus -->
      <strong id="saved-h" tabindex="-1" autofocus>{v.saved ?? W.backInMine}</strong>
      {#if v.saved}<p>{W.savedNote}</p>{/if}
    </section>
  {/if}

  {#if form?.screen === 'deleteConflict' || form?.screen === 'deleteFailed' || form?.screen === 'deleteRefused'}
    <section class="note note-brick" role="status" aria-labelledby="delete-note-h">
      {#if form.screen === 'deleteConflict'}
        <strong id="delete-note-h" tabindex="-1">{W.deleteConflictTitle}</strong>
        <p>{W.deleteConflictBody(form.who ?? W.edit.someone, since(form.at))}</p>
      {:else if form.screen === 'deleteRefused'}
        <strong id="delete-note-h" tabindex="-1">{W.deleteRefusedTitle}</strong>
        <p>{W.deleteRefusedBody}</p>
      {:else}
        <strong id="delete-note-h" tabindex="-1">{W.unreachable}</strong>
      {/if}
    </section>
  {/if}

  <p class="place label"><PlaceMark kind={p.place} size={18} /><span>{v.placeLine}</span></p>
  <!-- svelte-ignore a11y_autofocus -->
  <h1 class="title" tabindex="-1" autofocus={fromEditor && !v.saved && !data.justRestored}><bdi>{v.title}</bdi></h1>
  <p class="line">{p.oneLine}</p>

  <div class="actions">
    {#if v.actions.edit}<a class="btn btn-main" href={`/page/${p.id}/edit`}>{W.editPage}</a>{/if}
    <!-- "Suggest it for My team" has no screen yet: plain text, not a link and not a button (ruled), until its screen exists. -->
    {#if v.actions.suggestForTeam}<span class="plain">{W.suggestForTeam}</span>{/if}
    {#if v.actions.suggestChange}<a class="btn btn-main" href={`/page/${p.id}/suggest`}>{W.suggestChange}</a>{/if}
    {#if v.whoDecides}<span class="meta">{v.whoDecides}</span>{/if}
  </div>

  {#each v.disagreements as d (d.key)}
    <section class="note note-amber disagree" aria-labelledby={`dis-${d.key}`}>
      <strong id={`dis-${d.key}`}>{d.title}</strong>
      <p>{d.body}</p>
      <div class="two">
        {#each [d.mine, d.other] as side}
          <div class="side">
            <h2 class="small-head">{side.head}</h2>
            <p class="brief-text">{side.statement}</p>
            <p class="meta">{side.sources}{#if side.owner}<br />{side.owner}{/if}</p>
          </div>
        {/each}
      </div>
      {#if d.openHref}<a class="btn open" href={d.openHref}>{d.openLabel}</a>{/if}
    </section>
  {/each}

  <dl class="facts">
    {#if v.facts.owner}<div><dt class="meta">{W.facts.owner}</dt><dd><bdi>{v.facts.owner}</bdi></dd></div>{/if}
    {#if v.facts.source}
      {@const s = v.facts.source}
      <!-- With a link, the date is a line of its own and there is no comma at all; with none, the comma follows the name's last word with no space, and a line never breaks before a comma (the 300 to 900 wide sweep in page.spec.ts proves it). -->
      <div><dt class="meta">{W.facts.source}</dt><dd>{#if s.link}<Ref href={s.link} external class="tap"><bdi>{s.name}</bdi></Ref>{#if s.date}<time class="own">{s.date}</time>{/if}{:else}<bdi>{s.name}</bdi>{#if s.date}, <time>{s.date}</time>{/if}{/if}</dd></div>
    {/if}
    <div><dt class="meta">{W.facts.checked}</dt><dd><time>{v.facts.checked}</time></dd></div>
    {#if v.facts.review}
      <div><dt class="meta">{W.facts.reviewBy}</dt><dd><time>{v.facts.review.date}</time> <span class="chip" class:chip-amber={v.facts.review.chip.tone === 'amber'}>{v.facts.review.chip.text}</span></dd></div>
    {/if}
  </dl>

  <div class="body">
    <div class="text"><Rich blocks={v.blocks} /></div>
    <aside>
      <section class="panel" aria-labelledby="his-h">
        <h2 id="his-h" class="section">{W.historyTitle}</h2>
        {#if v.history}
          <p>{v.history.what}</p>
          <p class="meta"><time>{v.history.when}</time></p>
        {/if}
        <!-- With History on (NYX_HISTORY) older versions have their screen: a link. With it off they have none: plain text, not a link and not a button (ruled). -->
        {#if data.historyOn}
          <a class="textlink older" href={`/page/${p.id}/history`}>{W.olderVersions}</a>
        {:else}
          <p class="plain older">{W.olderVersions}</p>
        {/if}
      </section>
      {#if v.truncated}<p class="meta">{W.moreNotShown}</p>{/if}
      {#if canDelete}
        <form method="POST" use:enhance={delSubmit} class="delete">
          <input type="hidden" name="base_version" value={p.version} />
          {#if form?.screen === 'confirmDelete'}
            <section class="panel" aria-labelledby="delete-h">
              <h2 id="delete-h" class="section" tabindex="-1">{W.deleteConfirmTitle}</h2>
              <p>{W.deleteConfirmBody}</p>
              <div class="actions">
                <button type="submit" class="btn btn-danger" formaction="?/delete">{W.deletePage}</button>
                <a class="btn" href={`/page/${p.id}`}>{W.keepIt}</a>
              </div>
            </section>
          {:else}
            <button type="submit" class="textlink textlink-brick" formaction="?/askDelete">{W.deletePage}</button>
          {/if}
        </form>
      {/if}
    </aside>
  </div>

  {#if v.linkedFrom.length}
    <section class="panel linked" aria-labelledby="linked-h">
      <h2 id="linked-h" class="section">{W.linkedFromTitle}</h2>
      <ul class="rows">
        {#each v.linkedFrom as l, i (i)}
          <li><Ref href={l.href} class="row-link"><bdi>{l.title}</bdi></Ref><p class="meta">{l.line}</p></li>
        {/each}
      </ul>
      {#if v.linkedMore}<p class="meta more">{W.moreNotShown}</p>{/if}
    </section>
  {/if}
</article>
{#snippet failed()}<h1 class="title">{W.wentWrong}</h1>{/snippet}
</svelte:boundary>

<style>
  .page { container-type: inline-size; max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: start; }
  .back { display: inline-flex; align-items: center; gap: var(--space-1); min-height: var(--target); font: 700 var(--t-button)/var(--lh-button) var(--font-app); text-decoration: none; margin-top: calc(var(--space-2) * -1); }
  .place { display: flex; align-items: center; gap: var(--space-2); margin-top: var(--space-2); }
  .saved, .disagree, .facts, .body, .linked { justify-self: stretch; }
  .saved { margin-bottom: calc(var(--space-2) * -1); }
  .saved strong:focus, .title:focus { outline: none; }
  .saved strong:focus-visible, .title:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
  .actions { align-items: center; gap: var(--space-3) var(--space-4); }
  .plain { font: 700 var(--t-button)/var(--lh-button) var(--font-app); color: var(--text-quiet); }
  .older { margin-top: var(--space-2); }
  a.older { display: inline-flex; }
  @media (max-width: 699.98px) { .actions .btn, .open { width: 100%; } }
  .disagree > .two { display: grid; gap: var(--space-4); margin: var(--space-4) 0; }
  .disagree .side { background: var(--surface); border: var(--hairline) solid var(--line); border-radius: var(--corner); padding: var(--space-4) var(--space-5); color: var(--text); }
  .disagree .side p { margin-top: var(--space-2); }
  .disagree .side .meta { color: var(--text-quiet); }
  .disagree .btn { color: var(--text); }
  @media (min-width: 700px) { .disagree > .two { grid-template-columns: 1fr 1fr; } }
  .facts { display: grid; grid-template-columns: 1fr; gap: var(--space-4) var(--space-5); margin: 0; padding: var(--space-4) 0; border-block: var(--hairline) solid var(--line); }
  /* two across only when each fact has at least 140 wide (2 x 140 and the gap, 304), four across only when each still has (4 x 140 and the gaps, 632) */
  @container (min-width: 19rem) { .facts { grid-template-columns: 1fr 1fr; } }
  @container (min-width: 40rem) { .facts { grid-template-columns: repeat(4, 1fr); } }
  .facts dd { margin: 0; }
  /* a source with a link: the date is its own line (the link's words may wrap, the date never shares a line with a comma) */
  .facts :global(time.own) { display: block; }
  /* The text and the side column sit side by side when both fit (text not under 22rem); otherwise the side column goes below. No second breakpoint. */
  .body { display: flex; flex-wrap: wrap; gap: var(--space-5) var(--space-6); align-items: flex-start; margin-top: var(--space-2); }
  .text { flex: 999 1 22rem; min-width: 0; }
  .body aside { flex: 1 1 var(--side-column); display: grid; gap: var(--space-4); min-width: 0; }
  .linked li { padding: var(--space-3) 0; }
  .linked li:first-child { padding-top: 0; }
  .linked li:last-child { padding-bottom: 0; }
  .more { margin-top: var(--space-2); }
  .note-brick { background: var(--brick-tint); border-color: var(--brick-border); color: var(--brick); justify-self: stretch; }
  .note-brick > p { color: var(--text); }
  .btn-danger { color: var(--brick); border-color: var(--brick); }
  .btn-danger:hover { background: var(--brick-tint); color: var(--brick); }
  .delete .panel { display: grid; gap: var(--space-3); }
  #delete-h:focus, #delete-note-h:focus { outline: none; }
  #delete-h:focus-visible, #delete-note-h:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
