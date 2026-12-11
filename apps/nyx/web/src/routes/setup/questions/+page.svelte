<script lang="ts">
  import { goto } from '$app/navigation';
  import { moveFrom, questionRows, quietNote } from '#lib/setup.ts';
  import { createSetupPoll } from '#lib/setup-poll.svelte.ts';
  import { W } from '#lib/words.ts';
  import CopyBlock from '#lib/ui/CopyBlock.svelte';
  import Steps from '#lib/ui/Steps.svelte';

  let { data } = $props();
  const poll = createSetupPoll(() => data.status);
  const s = $derived(poll.status);
  const q = W.setup.questions;
  const quiet = $derived(quietNote(s));

  // At six answers this page moves on by itself, replacing itself in the history (Back does not land here only to be sent on again).
  $effect(() => {
    const to = moveFrom('questions', s);
    if (to) void goto(to, { replaceState: true });
  });
</script>

<svelte:head><title>{q.title}{W.titleSuffix}</title></svelte:head>

<h1 class="title">{q.title}</h1>
<p class="line">{q.sub}</p>
<CopyBlock lines={[q.request]} label={q.copy} showText={false} kind="main" />
{#if quiet}
  <section class="note note-amber" aria-labelledby="quiet-h">
    <strong id="quiet-h">{quiet.title}</strong>
    <p>{quiet.body}</p>
  </section>
{/if}
<section class="panel list" aria-labelledby="progress-h">
  <h2 id="progress-h" class="section">{q.answeredOf(s.answered, s.total)}</h2>
  <Steps items={questionRows(s, data.zone)}>
    {#snippet item(row)}
      <b class="small-head">{row.title}</b>
      <span class="meta">{row.line}</span>
    {/snippet}
  </Steps>
</section>
<p class="meta">{q.saveNote}</p>
{#if poll.problem}<p class="meta problem">{poll.problem === 'unreachable' ? W.unreachable : W.wentWrong}</p>{/if}
<p class="finish"><a class="textlink" href="/">{W.setup.finishLater}</a></p>

<style>
  .list { width: 100%; display: grid; gap: var(--space-4); }
  .list > :global(.section) { margin-bottom: 0 !important; }
  .finish { justify-self: center; }
  .problem { color: var(--text-quiet); }
  .note { width: 100%; }
  .small-head { display: block; }
</style>
