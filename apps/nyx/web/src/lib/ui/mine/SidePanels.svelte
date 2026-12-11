<script lang="ts">
  import type { MineView } from '#lib/mine.ts';
  import { W } from '#lib/words.ts';
  import Ref from '../Ref.svelte';
  let { view, reviews = true }: { view: MineView; reviews?: boolean } = $props();
</script>

{#if reviews}
<section class="panel" aria-labelledby="rev-h">
  <h2 id="rev-h" class="section">{W.sections.reviews}</h2>
  {#if view.reviews.length}
    <ul class="rows">
      {#each view.reviews as r}
        <li><Ref href={r.href} class="row-link"><bdi>{r.title}</bdi></Ref><p class="meta">{r.line}</p></li>
      {/each}
    </ul>
    <a class="btn" href="/reviews">{W.openReviews}</a>
  {:else}
    <p class="quiet">{W.nothingWaiting}</p>
  {/if}
</section>
{/if}

{#if view.suggestions.length}
  <section class="panel" aria-labelledby="sug-h">
    <h2 id="sug-h" class="section">{W.sections.suggestions}</h2>
    <ul class="rows">
      {#each view.suggestions as s}
        <li>
          <span class="chip" class:chip-lake={s.state === 'approved'} class:chip-amber={s.state === 'question' || s.state === 'expired'}>{s.label}</span>
          <Ref href={s.href} class="row-link"><bdi>{s.title}</bdi></Ref>
          <p class="meta" class:said={s.state === 'question' || s.state === 'rejected'}>{s.line}</p>
        </li>
      {/each}
    </ul>
  </section>
{/if}

{#if view.recent.length}
  <section class="panel" aria-labelledby="rec-h">
    <h2 id="rec-h" class="section">{W.sections.recent}</h2>
    <ul class="rows">
      {#each view.recent as r}
        <li><Ref href={r.href} class="row-link"><bdi>{r.title}</bdi></Ref><p class="meta">{r.line}</p></li>
      {/each}
    </ul>
  </section>
{:else}
  <!-- Mine with no pages yet: the way to bring a folder of notes in -->
  <section class="panel" aria-labelledby="imp-h">
    <h2 id="imp-h" class="section">{W.import.offerTitle}</h2>
    <p class="meta">{W.import.hint}</p>
    <a class="btn" href="/import">{W.import.name}</a>
  </section>
{/if}

<style>
  li { padding: var(--space-3) 0; }
  li:first-child { padding-top: 0; }
  li:last-child { padding-bottom: 0; }
  .chip { margin-top: var(--space-2); }
  /* A question or a reason is someone's own words: in the text color */
  .said { color: var(--text); }
  section :global(.btn) { margin-top: var(--space-2); }
</style>
