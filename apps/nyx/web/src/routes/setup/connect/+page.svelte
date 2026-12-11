<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { CONNECT_WAIT_MS, connectedAt, sourceRows } from '#lib/setup.ts';
  import { createSetupPoll } from '#lib/setup-poll.svelte.ts';
  import { ui } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  import CopyBlock from '#lib/ui/CopyBlock.svelte';
  import Steps from '#lib/ui/Steps.svelte';

  let { data } = $props();
  const poll = createSetupPoll(() => data.status);
  const s = $derived(poll.status);
  const connected = $derived(s.connection.connected);
  const c = W.setup.connect;

  // "That didn't connect": only once the person has tried (copied something), and 2 minutes have gone by while the core has never heard from Claude
  // (`connection.since` is still null, API.md 13). It stays until Claude is connected. If the connection drops again the 2 minutes begin again.
  let tried = $state(false);
  let failed = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting = $derived(!connected && s.connection.since === null);
  $effect(() => {
    clearTimeout(timer);
    timer = undefined;
    failed = false;
    if (waiting && tried) timer = setTimeout(() => (failed = true), CONNECT_WAIT_MS);
  });
  $effect(() => {
    if (failed && waiting) ui.status = c.failedTitle;
  });
  $effect(() => () => clearTimeout(timer));

  // The page changing under the person (Claude connects while they look at the first step) is said, and the focus goes to the content.
  let was = untrack(() => connected);
  $effect(() => {
    const now = connected;
    if (now && !was) {
      ui.status = c.connected;
      void tick().then(() => document.getElementById('content')?.focus());
    }
    was = now;
  });
</script>

<svelte:head><title>{c.title}{W.titleSuffix}</title></svelte:head>

{#if connected}
  <!-- The spec has no title for this screen: its first line is the heading. -->
  <h1 class="line">{c.done}</h1>
  <section class="note note-blue conn" aria-labelledby="conn-h">
    <strong id="conn-h">{c.connected}</strong>
    {#if s.connection.signedInAs}<p><bdi>{c.signedInAs(s.connection.signedInAs)}</bdi></p>{/if}
    {#if connectedAt(s, data.zone)}<span class="chip">{connectedAt(s, data.zone)}</span>{/if}
  </section>
  <section class="panel canread" aria-labelledby="read-h">
    <h2 id="read-h" class="section">{c.canRead}</h2>
    <p class="quiet">{c.canReadNote}</p>
    {#if sourceRows(s).length}
    <ul class="rows">
      {#each sourceRows(s) as r (r.kind)}
        <li><span class="small-head">{r.label}</span><span class="chip" class:chip-lake={r.on}>{r.on ? c.on : c.off}</span></li>
      {/each}
    </ul>
    {:else}
    <p class="quiet">{c.none}</p>
    {/if}
  </section>
  <a class="btn btn-main" href="/setup/questions">{c.next}</a>
{:else}
  <h1 class="title">{c.title}</h1>
  {#if failed}
    <section class="note note-brick" aria-labelledby="failed-h">
      <strong id="failed-h">{c.failedTitle}</strong>
      <p>{c.failedBody}</p>
    </section>
  {/if}
  <Steps items={[{ n: 1 }, { n: 2 }, { n: 3 }]}>
    {#snippet item(it)}
      {#if it.n === 1}
        <p>{c.one}</p>
        <CopyBlock lines={s.connect.lines} label={W.setup.copy} name={c.copyLinesName} oncopy={() => (tried = true)} />
      {:else if it.n === 2}
        <p>{c.two}</p>
      {:else}
        <p>{c.three}</p>
      {/if}
    {/snippet}
  </Steps>
  <p class="meta">{W.claudeCodeNote}</p>
  <div class="panel chat">
    <p>{c.chat}</p>
    <CopyBlock lines={[s.connect.mcpUrl]} label={W.setup.copy} name={c.copyAddressName} oncopy={() => (tried = true)} />
    <p class="meta">{c.movesOn}</p>
  </div>
{/if}
{#if poll.problem}<p class="meta problem">{poll.problem === 'unreachable' ? W.unreachable : W.wentWrong}</p>{/if}
<p class="finish"><a class="textlink" href="/">{W.setup.finishLater}</a></p>

<style>
  .note { width: 100%; }
  .conn { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: var(--space-4); width: 100%; }
  .conn > :global(strong), .conn > :global(p) { grid-column: 1; }
  .conn .chip { grid-column: 2; grid-row: 1 / span 2; align-self: start; }
  .canread, .chat { width: 100%; display: grid; gap: var(--space-3); }
  .canread .rows li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); min-height: calc(var(--target) + var(--space-3)); }
  .chat .meta { margin-top: calc(var(--space-1) * -1); }
  .finish { justify-self: center; }
  .problem { color: var(--text-quiet); }
</style>
