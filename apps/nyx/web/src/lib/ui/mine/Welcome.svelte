<script lang="ts">
  import type { MineNew, PublicShell } from '#lib/server/types.ts';
  import { briefClock } from '#lib/mine.ts';
  import { W } from '#lib/words.ts';
  import Stars from '../Stars.svelte';
  import PlaceMark from '../PlaceMark.svelte';
  import Ref from '../Ref.svelte';
  import { pageHref } from '#lib/links.ts';

  let { mine, shell }: { mine: MineNew; shell: PublicShell } = $props();
  const w = $derived(mine.welcome);
</script>

<div class="stack">
  <section class="panel card" aria-labelledby="welcome-h">
    <header class="night">
      <h2 id="welcome-h" class="section">{W.welcome(shell.person.first)}</h2>
      <p class="meta">{W.welcomeSub}</p>
      <Stars />
    </header>
    <div class="body">
      {#if w.minePages !== null && w.minePages > 0}
        <p class="brief-text">
          {#if pageHref(w.mineFirst?.id ?? '')}<Ref href={pageHref(w.mineFirst!.id)!}>{W.pagesFromImport(w.minePages)}</Ref>{:else}{W.pagesFromImport(w.minePages)}{/if}. {W.welcomeBodyImported}
        </p>
      {:else}
        <p class="brief-text">{W.welcomeBody}</p>
      {/if}
      <div>
        <a class="btn btn-main" href="/setup">{W.setUp}</a>
      </div>
      <div class="import">
        <a class="btn" href="/import">{W.import.name}</a>
        <p class="meta">{W.import.hint}</p>
      </div>
    </div>
  </section>

  <section aria-labelledby="live-h">
    <h2 id="live-h" class="section">{W.liveHere}</h2>
    <ul class="panel rows live">
      <li><h3 class="small-head">{W.liveHereItems[0]}</h3><p class="quiet">{W.liveHereBrief(briefClock(mine))}</p></li>
      <li><h3 class="small-head">{W.liveHereItems[1]}</h3><p class="quiet">{W.liveHereOpenItems}</p></li>
      <li><h3 class="small-head">{W.liveHereItems[2]}</h3><p class="quiet">{W.liveHereReviews}</p></li>
    </ul>
  </section>

  {#if w.team || w.company}
  <section aria-labelledby="read-h">
    <h2 id="read-h" class="section">{W.alreadyRead}</h2>
    <ul class="panel rows readable">
      {#if w.team}
        <li>
          <p class="small-head place"><PlaceMark kind="team" size={20} /><span>{W.nav.team}</span></p>
          <Ref href="/team" class="row-link">{W.readableLine(w.team.name, w.team.pages)}</Ref>
        </li>
      {/if}
      {#if w.company}
        <li>
          <p class="small-head place"><PlaceMark kind="company" size={20} /><span>{W.nav.company}</span></p>
          <Ref href="/company" class="row-link">{W.readableLine(w.company.name, w.company.pages)}</Ref>
        </li>
      {/if}
    </ul>
  </section>
  {/if}
</div>

<style>
  .stack { display: grid; gap: var(--space-5); max-width: var(--content-max); }
  section > .section { margin-bottom: var(--space-3); }
  .card { padding: 0; overflow: hidden; }
  header { position: relative; padding: var(--space-5) var(--panel-pad); background: var(--night); color: var(--on-night); }
  header h2 { margin: 0 !important; }
  header .meta { color: var(--night-soft); }
  .body { padding: var(--panel-pad); display: grid; gap: var(--space-4); }
  .body p { max-width: min(100%, var(--measure-text)); }
  .import { display: grid; gap: var(--space-2); justify-items: start; }
  @media (max-width: 699.98px) { .body .btn { width: 100%; } }
  .live li { padding: var(--space-3) 0; }
  .live li:first-child { padding-top: 0; }
  .live li:last-child { padding-bottom: 0; }
  .readable li { padding: var(--space-3) 0; }
  .place { display: flex; align-items: center; gap: var(--space-2); }
</style>
