<script lang="ts">
  import { goto } from '$app/navigation';
  import { canSave, missingNote, moveFrom, readbackRows } from '#lib/setup.ts';
  import { createSetupPoll } from '#lib/setup-poll.svelte.ts';
  import { W } from '#lib/words.ts';
  import CopyBlock from '#lib/ui/CopyBlock.svelte';

  let { data } = $props();
  const poll = createSetupPoll(() => data.status);
  const s = $derived(poll.status);
  const c = W.setup.check;
  const missing = $derived(missingNote(s));

  // When set-up is done (the assistant saved it) this page moves on by itself, to Mine: there is no page after this one in this version.
  $effect(() => {
    const to = moveFrom('check', s);
    if (to) void goto(to, { replaceState: true });
  });
</script>

<svelte:head><title>{c.title}{W.titleSuffix}</title></svelte:head>

<h1 class="title">{c.title}</h1>
<p class="line">{c.sub}</p>
{#if missing}
  <section class="note note-brick" aria-labelledby="missing-h">
    <strong id="missing-h">{missing.title}</strong>
    <p>{missing.body}</p>
  </section>
{/if}
<ul class="panel rows back">
  {#each readbackRows(s) as r (r.key)}
    <li>
      <div class="said">
        <p class="meta">{r.label}</p>
        <p class="read answer" class:unsaid={r.answer === null}>{r.answer ?? c.unsaid}</p>
        {#if r.always}<p class="meta">{r.always}</p>{/if}
      </div>
      <!-- There is no write call for set-up: Fix is a line to copy, which makes the assistant change the answer. -->
      <CopyBlock lines={[r.request]} label={r.action} name={r.label} showText={false} kind="link" />
    </li>
  {/each}
</ul>
{#if s.truncated}<p class="meta">{W.moreNotShown}</p>{/if}
<div class="save">
  <CopyBlock lines={[c.saveRequest]} label={c.save} showText={false} kind="main" disabled={!canSave(s)} />
  <p class="meta">{W.copyNote}</p>
</div>
{#if poll.problem}<p class="meta problem">{poll.problem === 'unreachable' ? W.unreachable : W.wentWrong}</p>{/if}

<style>
  .back { width: 100%; padding-block: 0; }
  li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-4); align-items: start; padding: var(--space-4) 0; }
  .said { display: grid; gap: var(--space-1); min-width: 0; }
  .answer { white-space: pre-line; max-width: none; }
  .unsaid { color: var(--text-quiet); }
  li > :global(.copy) { margin-top: calc(var(--space-2) * -1); }
  .note { width: 100%; }
  .save { display: grid; gap: var(--space-3); justify-items: start; }
  .problem { color: var(--text-quiet); }
  @media (max-width: 699.98px) { .save, .save > :global(.copy) { justify-self: stretch; } }
</style>
