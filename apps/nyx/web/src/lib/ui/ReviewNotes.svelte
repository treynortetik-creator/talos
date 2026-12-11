<script lang="ts">
  // What a decision that did not go through says, above the review: the person's words are still in their box. (A moved page is told on the change itself.)
  import { page } from '$app/state';
  import { signInHref } from '#lib/returnto.ts';
  import { W } from '#lib/words.ts';

  let { screen, busy, retry, proposer, changed, shown }: { screen: string; busy: boolean; retry: string; proposer: string; changed: boolean; shown: number } = $props();
  const w = W.review;
</script>

{#if changed}
  <section class="note note-amber" aria-labelledby="changed-h">
    <strong id="changed-h" tabindex="-1">{w.changedTitle}</strong><p>{w.changedBody(proposer)}</p>
    <button type="submit" class="btn" formaction="?/reread" name="shown" value={shown} disabled={busy}>{w.reread}</button>
  </section>
{/if}
{#if screen === 'failed'}
  <section class="note note-brick" aria-labelledby="failed-h">
    <strong id="failed-h" tabindex="-1">{w.failedTitle}</strong><p>{w.failedBody}</p>
    <button type="submit" class="btn" formaction={`?/${retry}`} disabled={busy} aria-busy={busy ? 'true' : undefined}>{w.tryAgain}</button>
  </section>
{/if}
{#if screen === 'unsure'}
  {@const m = w.maybeBody()}
  <section class="note note-brick" aria-labelledby="unsure-h"><strong id="unsure-h" tabindex="-1">{w.maybeTitle}</strong><p>{m.before}<a href="/reviews">{m.link}</a>{m.after}</p></section>
{/if}
{#if screen === 'gone'}
  <section class="note note-brick" aria-labelledby="gone-h"><strong id="gone-h" tabindex="-1">{w.goneTitle}</strong><p>{w.goneBody}</p></section>
{/if}
{#if screen === 'refused'}
  <section class="note note-brick" aria-labelledby="refused-h"><strong id="refused-h" tabindex="-1">{w.refused}</strong></section>
{/if}
{#if screen === 'signedout'}
  <section class="note note-brick" aria-labelledby="signedout-h">
    <strong id="signedout-h" tabindex="-1">{W.signedOut}</strong><p>{w.notSent}</p>
    <a class="btn" href={signInHref(page.url.pathname, page.url.search)} data-sveltekit-reload>{W.signIn.title}</a>
  </section>
{/if}

<style>
  .note-brick > p, .note-amber > p { color: var(--text); }
  strong[tabindex='-1']:focus { outline: none; }
  strong[tabindex='-1']:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
