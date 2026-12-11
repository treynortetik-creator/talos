<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { isNetworkFailure } from '#lib/network.ts';
  import { dayOf } from '#lib/dates.ts';
  import { mineView } from '#lib/mine.ts';
  import { UNREACHABLE, leaveSignedOut, ui } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  import BriefCard from '#lib/ui/mine/BriefCard.svelte';
  import Loading from '#lib/ui/Loading.svelte';
  import OpenItems from '#lib/ui/mine/OpenItems.svelte';
  import SidePanels from '#lib/ui/mine/SidePanels.svelte';
  import Welcome from '#lib/ui/mine/Welcome.svelte';

  let { data, form } = $props();
  const zone = $derived(data.shell.zone);
  const today = () => dayOf(new Date().toISOString(), zone);

  // [Bring it back]: one press is one POST (a second press while the first is on its way does nothing). With scripts off the button is a plain form post.
  // A restore is safe to repeat (a second one answers "already back"), so a failure of any kind offers it again.
  let busy = $state(false);
  let netFailed = $state(false);
  const restoreId = $derived(form?.screen === 'restoreFailed' ? form.id : data.deletedId);
  const screen = $derived(netFailed ? 'restoreFailed' : (form?.screen ?? null));
  const submit: SubmitFunction = ({ cancel }) => {
    if (busy) return cancel();
    busy = true;
    netFailed = false;
    return async ({ result, update }) => {
      if (result.type !== 'redirect') busy = false;
      if (result.type === 'error' && (isNetworkFailure(result.error) || result.error?.message === UNREACHABLE)) {
        netFailed = true;
      } else {
        await update({ reset: false });
      }
      if (result.type !== 'redirect') {
        await tick();
        document.getElementById('restore-h')?.focus();
      }
    };
  };

  // Said as dates, not "today" and "yesterday": a page left open past midnight with no connection to load it again.
  let sinceMidnight = $state(false);
  const dated = $derived(sinceMidnight);

  $effect(() => {
    let live = true;
    ui.status = W.loading; // (the loading element says it as well)
    void data.mine.then(async (a) => {
      if (!live) return;
      if (a.ok) ui.status = W.announceMine;
      else if (a.kind === 'signed_out') {
        // The person is signed out, and this page began as theirs. A whole new page that is only the signed-out line replaces this one,
        // so nothing of them is left in what is on the screen.
        ui.signedOut = true;
        ui.status = W.signedOut;
        await tick();
        document.getElementById('content')?.focus();
        leaveSignedOut();
      } else ui.status = a.kind === 'unreachable' ? W.unreachable : W.wentWrong;
    });
    return () => {
      live = false;
    };
  });

  // An open tab that comes back on a new day loads Mine again, so yesterday's page is never left standing as today's. With no connection it cannot,
  // so it stops saying "today": it says dates until the connection is back, and then loads again.
  onMount(() => {
    const loaded = today();
    const check = () => {
      if (document.visibilityState !== 'visible' || today() === loaded) return;
      if (navigator.onLine) location.reload();
      else sinceMidnight = true;
    };
    const back = () => {
      if (sinceMidnight && navigator.onLine) location.reload();
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', back);
    window.addEventListener('offline', check);
    const timer = setInterval(check, 60_000);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', back);
      window.removeEventListener('offline', check);
      clearInterval(timer);
    };
  });
</script>

<svelte:head><title>{ui.signedOut ? W.signedOut : W.mineTitle}{W.titleSuffix}</title></svelte:head>

{#if ui.signedOut}
  <h1 class="title">{W.signedOut}</h1>
{:else}
  <div class="head">
    <h1 class="title">{W.mineTitle}</h1>
    <p class="app-text quiet">{W.mineOnly}</p>
  </div>

  {#if screen === 'restoreGone'}
    <section class="note note-brick deleted" role="status" aria-labelledby="restore-h"><strong id="restore-h" tabindex="-1">{W.restoreGone}</strong></section>
  {:else if screen === 'restoreFailed'}
    <section class="note note-brick deleted" role="status" aria-labelledby="restore-h">
      <strong id="restore-h" tabindex="-1">{W.restoreFailed}</strong>
      {#if restoreId}{@render bringBack(restoreId)}{/if}
    </section>
  {:else if data.deleted}
    <section class="note note-blue deleted" role="status" aria-labelledby="deleted-h">
      <strong id="deleted-h" tabindex="-1">{W.deletedNote}</strong>
      {#if data.deletedId}
        {@render bringBack(data.deletedId)}
        <p>{W.restoreAlso}</p>
      {/if}
    </section>
  {/if}

  <div>
    {#await data.mine}
      <Loading />
    {:then a}
      <svelte:boundary onerror={() => (ui.status = W.wentWrong)}>
        {#if !a.ok}
          <p class="read">{a.kind === 'unreachable' ? W.unreachable : W.wentWrong}</p>
        {:else if !a.mine.setUp}
          <Welcome mine={a.mine} shell={data.shell} />
        {:else}
          {@const v = mineView(a.mine, zone, { dated })}
          <div class="grid">
            <div class="main">
              {#if v.brief.kind !== 'none'}<BriefCard view={v.brief} />{/if}
              <OpenItems items={v.openItems} />
              {#if v.truncated}<p class="meta">{W.moreNotShown}</p>{/if}
            </div>
            <aside class="side"><SidePanels view={v} reviews={data.reviewsOn} /></aside>
          </div>
        {/if}
        {#snippet failed()}<p class="read">{W.wentWrong}</p>{/snippet}
      </svelte:boundary>
    {/await}
  </div>
{/if}

{#snippet bringBack(id: string)}
  <form method="POST" action="?/restore" use:enhance={submit}>
    <input type="hidden" name="id" value={id} />
    <button type="submit" class="btn" disabled={busy} aria-busy={busy ? 'true' : undefined}>{W.bringItBack}</button>
  </form>
{/snippet}

<style>
  .head { margin-bottom: var(--space-5); }
  .head p { margin-top: var(--space-1); }
  .deleted { margin-bottom: var(--space-5); max-width: var(--content-max); }
  .deleted form { margin-top: var(--space-3); }
  .deleted p { margin-top: var(--space-2); }
  .deleted strong:focus { outline: none; }
  /* Two columns when both fit: the main column never gets narrower than 24rem (otherwise the side column wraps below it). No second breakpoint. */
  .grid { display: flex; flex-wrap: wrap; gap: var(--space-5) var(--space-6); max-width: var(--content-max); align-items: flex-start; }
  .main { flex: 999 1 24rem; }
  .side { flex: 1 1 var(--side-column); }
  .main, .side { display: grid; gap: var(--space-5); min-width: 0; }
</style>
