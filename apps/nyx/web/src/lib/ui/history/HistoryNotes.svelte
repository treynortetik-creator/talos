<script lang="ts">
  // What a bring back said: the version is back (once, after it was), or why it was not. Every note that is a refusal says "nothing was brought back".
  // The retry is offered only when nothing was sent (a connect failure): a send that may have got through is never offered again, the list is where to look.
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { signInHref } from '#lib/returnto.ts';
  import { W } from '#lib/words.ts';
  import type { createSender } from '../sender.svelte.ts';

  type Sender = ReturnType<typeof createSender>;

  type Form = { screen?: string; token?: string | null; n?: number | null; base?: number | null; who?: string | null; at?: string | null } | null | undefined;
  let { screen, form, sender, retryAction }: { screen: string; form: Form; sender: Sender; retryAction: string } = $props();
  const w = W.history;
</script>

{#if screen === 'moved'}
  <section class="note note-amber" aria-labelledby="moved-h">
    <strong id="moved-h" tabindex="-1">{W.edit.conflictTitle}</strong>
    <p>{w.movedBody(form?.who ?? W.edit.someone, form?.at ?? '')}</p>
  </section>
{:else if screen === 'failed' || screen === 'problem'}
  <section class="note note-brick" aria-labelledby="failed-h">
    <strong id="failed-h" tabindex="-1">{w.failedTitle}</strong>
    <p>{screen === 'failed' ? w.failedBody : w.problemBody}</p>
    {#if form?.n && form?.base}
      <form method="POST" action={retryAction} use:enhance={sender.submit}>
        <input type="hidden" name="token" value={form.token ?? ''} />
        <input type="hidden" name="n" value={form.n} />
        <input type="hidden" name="base_version" value={form.base} />
        <button type="submit" class="btn" disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.tryAgain}</button>
      </form>
    {/if}
  </section>
{:else if screen === 'unsure'}
  <section class="note note-brick" aria-labelledby="unsure-h">
    <strong id="unsure-h" tabindex="-1">{w.maybeTitle}</strong>
    <p>{w.maybeBody}</p>
  </section>
{:else if screen === 'refused' || screen === 'invalid' || screen === 'same'}
  <section class="note note-brick" aria-labelledby="refused-h">
    <strong id="refused-h" tabindex="-1">{w.failedTitle}</strong>
    <p>{screen === 'same' ? w.same : w.refusedBody}</p>
  </section>
{:else if screen === 'signedout'}
  <section class="note note-brick" aria-labelledby="signedout-h">
    <strong id="signedout-h" tabindex="-1">{W.signedOut}</strong>
    <p>{w.notBrought}</p>
    <a class="btn" href={signInHref(page.url.pathname, page.url.search, true, true)} data-sveltekit-reload>{W.signIn.title}</a>
  </section>
{/if}

<style>
  .note-brick > p, .note-amber > p { color: var(--text); }
  strong[tabindex='-1']:focus { outline: none; }
  strong[tabindex='-1']:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
