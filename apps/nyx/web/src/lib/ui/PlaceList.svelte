<script lang="ts">
  // The My team and Company lists (boards TeamList*, CompanyList*): the header, the list's own search, the three filters, the sections as tables on a computer
  // and as stacked rows on a phone. Everything is a link or a plain form: it works with scripts off.
  import { untrack } from 'svelte';
  import { W } from '#lib/words.ts';
  import Ref from './Ref.svelte';

  type View = import('#lib/places.ts').ListView;
  let { view, q, filter, sent = null }: { view: View; q: string; filter: string; sent?: string | null } = $props();
  const w = W.team;
  const kind = $derived(view.kind);
  // The words in the box follow the address (a filter, or Back, changes them); typing changes them until the form is sent.
  let typed = $state(untrack(() => q));
  $effect(() => {
    typed = q;
  });
</script>

<div class="list">
  <header class="head">
    <div class="who">
      <h1 class="title">{W.titles[kind]}</h1>
      <p class="meta" id="list-header">{view.header}</p>
    </div>
    {#if view.button && view.state !== 'empty'}<a class="btn head-btn" href={view.button.href}>{view.button.label}</a>{/if}
  </header>

  {#if sent}<section class="note note-blue" role="status"><p>{sent}</p></section>{/if}

  {#if view.state === 'empty'}
    <section class="panel empty" aria-labelledby="empty-h">
      <h2 id="empty-h" class="section">{w.empty.title(kind)}</h2>
      <p class="read">{w.empty.body(kind)}</p>
      <div class="actions">
        {#if view.emptyButton}<a class="btn btn-main" href={view.emptyButton.href}>{view.emptyButton.label}</a>{/if}
        <a class="btn" href="/">{w.empty.backToMine}</a>
      </div>
    </section>
  {:else}
    <form class="find" method="GET" action={`/${kind}`} role="search">
      <label for="list-q" class="label">{view.searchLabel}</label>
      <input id="list-q" name="q" type="search" class="input" placeholder={w.searchHint} bind:value={typed} autocomplete="off" enterkeyhint="search" />
      {#if filter !== 'all'}<input type="hidden" name="show" value={filter} />{/if}
    </form>

    <div class="filters" role="group" aria-label={w.filtersName}>
      {#each view.filters as f (f.key)}
        <a class="filter" class:on={f.on} aria-current={f.on ? 'true' : undefined} href={f.href}>{f.label}</a>
      {/each}
    </div>

    {#if view.state === 'none'}
      <section class="panel none" aria-labelledby="none-h">
        <h2 id="none-h" class="section"><bdi>{w.noneTitle(kind, q)}</bdi></h2>
        <p class="read">{w.noneBody}</p>
        <div class="actions">
          <a class="btn btn-main" href={view.noneLook}>{w.lookEverywhere}</a>
          <a class="btn" href={view.noneClear}>{w.clearSearch}</a>
        </div>
      </section>
    {:else}
      {#if view.found}<p class="meta found" role="status"><bdi>{view.found}</bdi></p>{/if}
      {#if view.allSections}<a class="back" href={view.allSections}>{w.allSections}</a>{/if}
      {#if view.filterNone}<p class="read">{w.filterNone}</p>{/if}
      {#each view.sections as s, n (s.key)}
        <section class="group" aria-labelledby={`sec-${n}`}>
          <h2 id={`sec-${n}`} class="section"><bdi>{s.name}</bdi></h2>
          <div class="panel table-panel">
            <table>
              <thead>
                <tr><th scope="col">{w.columns.page}</th><th scope="col">{w.columns.owner}</th><th scope="col">{w.columns.checked}</th><th scope="col">{w.columns.review}</th></tr>
              </thead>
              <tbody>
                {#each s.rows as r (r.key)}
                  <tr>
                    <td class="page"><Ref href={r.href} class="row-link"><bdi>{r.title}</bdi></Ref><span class="one"><bdi>{r.oneLine}</bdi></span></td>
                    <td class="owner">{#if r.owner}<span class="owner-label">{w.ownerLabel}{' '}</span><bdi>{r.owner}</bdi>{/if}</td>
                    <td class="checked"><span class="only-phone">Checked{' '}</span><time>{r.checked}</time></td>
                    <td class="review">{#if r.review}<span class="chip" class:chip-amber={r.review.tone === 'amber'}>{r.review.text}</span>{:else}<span class="sr-only">{w.noReview}</span>{/if}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
            {#if s.seeAll}<a class="btn see-all" href={s.seeAll.href} aria-describedby={`sec-${n}`}>{s.seeAll.label}</a>{/if}
          </div>
        </section>
      {/each}
      {#if view.capped}<p class="meta">{W.moreNotShown}</p>{/if}
      {#if view.more}<p class="more"><a class="btn" href={view.more.href}>{view.more.label}</a></p>{/if}
    {/if}
  {/if}
</div>

<style>
  .list { max-width: var(--content-max); display: grid; gap: var(--space-4); justify-items: stretch; }
  .head { display: flex; flex-wrap: wrap; gap: var(--space-4); align-items: flex-start; justify-content: space-between; }
  .who { display: grid; gap: var(--space-2); flex: 1 1 20rem; min-width: 0; }
  .head-btn { flex: 0 0 auto; }
  @media (max-width: 699.98px) { .head-btn, .empty .btn, .none .btn { width: 100%; } .head { display: grid; } }
  .note-blue { background: var(--lake-tint); border-color: var(--note-border); }

  .find { display: grid; gap: var(--space-2); margin-top: var(--space-2); }
  .input {
    width: 100%; min-width: 0; min-height: var(--field); padding: var(--space-3) var(--space-4); font: 400 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text);
    background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .input::placeholder { color: var(--text-quiet); opacity: 1; }
  .filters { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  .filter {
    display: inline-flex; align-items: center; min-height: var(--target); padding: 0 var(--space-4); text-decoration: none; color: var(--text);
    font: 400 var(--t-button)/var(--lh-button) var(--font-app); background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .filter:hover { background: var(--sunk); color: var(--text); }
  .filter.on { background: var(--lake-tint); color: var(--lake-deep); border-color: var(--lake); border-width: var(--stroke); font-weight: 700; }
  .back { display: inline-flex; align-items: center; min-height: var(--target); justify-self: start; font: 700 var(--t-button)/var(--lh-button) var(--font-app); }
  .found { margin-top: var(--space-2); }

  .group { display: grid; gap: var(--space-3); margin-top: var(--space-2); }
  .table-panel { padding: var(--space-2) var(--panel-pad) var(--space-5); }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text-quiet); padding: var(--space-4) var(--space-3) var(--space-3) 0; border-bottom: var(--hairline) solid var(--line); }
  td { padding: var(--space-4) var(--space-3) var(--space-4) 0; border-bottom: var(--hairline) solid var(--line); vertical-align: top; }
  tbody tr:last-child td { border-bottom: 0; }
  .page { width: 50%; }
  .one { display: block; font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text-quiet); }
  .only-phone, .owner-label { display: none; }
  .see-all { margin-top: var(--space-2); }
  .none, .empty { display: grid; gap: var(--space-3); justify-items: start; }
  .none .actions, .empty .actions { justify-self: stretch; }
  .more { margin-top: var(--space-2); }

  @media (max-width: 699.98px) {
    .table-panel { padding: var(--space-2) var(--space-4) var(--space-4); }
    thead { position: absolute; width: var(--hairline); height: var(--hairline); overflow: hidden; clip-path: inset(50%); }
    table, tbody { display: block; }
    tr { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-4); padding: var(--space-4) 0; border-bottom: var(--hairline) solid var(--line); }
    tbody tr:last-child { border-bottom: 0; }
    td { display: block; padding: 0; border: 0; }
    .page { width: 100%; }
    .only-phone { display: inline; }
    /* the column names are not drawn on a phone: the owner's name still says what it is, to a screen reader */
    .owner-label { display: inline; position: absolute; width: var(--hairline); height: var(--hairline); overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .see-all { width: 100%; }
  }
</style>
