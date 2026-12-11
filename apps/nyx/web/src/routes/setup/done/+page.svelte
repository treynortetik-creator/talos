<script lang="ts">
  import { doneView } from '#lib/setup.ts';
  import { createSetupPoll } from '#lib/setup-poll.svelte.ts';
  import { W } from '#lib/words.ts';
  import CopyBlock from '#lib/ui/CopyBlock.svelte';
  import Stars from '#lib/ui/Stars.svelte';

  let { data } = $props();
  const poll = createSetupPoll(() => data.status);
  const v = $derived(doneView(poll.status, data.zone));
  const d = W.setup.done;
</script>

<svelte:head><title>{d.saved}{W.titleSuffix}</title></svelte:head>

<section class="note note-blue saved" aria-labelledby="saved-h">
  <h1 id="saved-h" class="small-head">{d.saved}</h1>
  <p>{d.savedBody}</p>
</section>

{#if v.pages.length > 0}
  <section class="card panel" aria-labelledby="pages-h">
    <header class="night">
      <h2 id="pages-h" class="section">{d.pages}</h2>
      {#if v.madeFrom}<p class="meta">{v.madeFrom}</p>{/if}
      <Stars />
    </header>
    <ul>
      {#each v.pages as p, i (i)}
        <li>
          <h3 class="small-head">{p.title}</h3>
          {#if p.href}<a class="textlink" href={p.href}>{d.readAndFix}<span class="sr-only"> {p.title}</span></a>{/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

{#if v.brief}
  <section class="panel brief" aria-labelledby="brief-h">
    <h2 id="brief-h" class="small-head">{d.brief}</h2>
    <p class="app-text">{v.brief}</p>
  </section>
{/if}

<div class="actions">
  <a class="btn btn-main" href="/">{d.goToMine}</a>
  <CopyBlock lines={[d.changeRequest]} label={d.changeAnswer} showText={false} />
</div>
<p class="meta">{W.copyNote}</p>
{#if poll.problem}<p class="meta problem">{poll.problem === 'unreachable' ? W.unreachable : W.wentWrong}</p>{/if}

<style>
  .saved { width: 100%; }
  .card { width: 100%; padding: 0; overflow: hidden; }
  header { position: relative; padding: var(--space-5) var(--panel-pad); }
  header h2 { margin: 0; }
  .night { background: var(--night); color: var(--on-night); }
  .night .meta { color: var(--night-soft); }
  li { display: grid; gap: var(--space-2); justify-items: start; margin: 0 var(--panel-pad); padding: var(--space-4) 0; border-top: var(--hairline) solid var(--line); }
  li:first-child { border-top: 0; }
  li :global(.textlink) { min-height: var(--target); display: inline-flex; align-items: center; }
  .brief { width: 100%; display: grid; gap: var(--space-2); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: center; }
  .problem { color: var(--text-quiet); }
  @media (max-width: 699.98px) { .actions, .actions > :global(.btn), .actions > :global(.copy) { width: 100%; } .actions > :global(.btn) { box-sizing: border-box; } }
</style>
