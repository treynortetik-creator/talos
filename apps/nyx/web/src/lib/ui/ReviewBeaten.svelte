<script lang="ts">
  // "Someone else decided first": who, as what and when, and the person's own words, still here, with the way to suggest the change with that reason.
  import { formatTime } from '#lib/dates.ts';
  import { W } from '#lib/words.ts';

  type Beaten = { did: string; who: string | null; asOwner: boolean | null; at: string | null };
  let { mode, beaten, proposer, pageHref, note, zone }: { mode: string; beaten: Beaten | null; proposer: string; pageHref: string | null; note: string; zone: string } = $props();
  const w = W.review;
  const mine = $derived<'approval' | 'rejection' | 'question'>(mode === 'approve' ? 'approval' : mode === 'ask' ? 'question' : 'rejection');
  const DID = ['approved', 'rejected', 'asked', 'withdrawn', 'expired'] as const;
  const unknown = $derived(beaten?.did === 'unknown');
  const did = $derived((DID as readonly string[]).includes(beaten?.did ?? '') ? (beaten?.did as (typeof DID)[number]) : 'approved');
</script>


  <section class="note note-amber" aria-labelledby="beaten-h">
    <strong id="beaten-h" tabindex="-1">{w.beatenTitle}</strong>
    {#if unknown}
      <p>{w.beatenUnknown}</p>
    {:else if mode === 'withdraw'}
      <p>{w.beatenOwn(beaten?.who ?? 'Someone else', did, beaten?.at ? formatTime(beaten.at, zone) : 'some time')}</p>
    {:else}
    <p>{w.beatenBody(beaten?.who ?? 'Someone else', beaten?.asOwner ?? null, did, beaten?.at ? formatTime(beaten.at, zone) : 'some time', mine, proposer)}</p>
    {/if}
    {#if note.trim() && mode !== 'withdraw'}
      <p>{w.beatenWords(mode === 'ask' ? 'question' : 'reason')}</p>
      <p class="quote read">"{note}"</p>
    {/if}
    <!-- the words go to the suggest screen, on the page as it is now (a post to another page: no script needed, and none is used) -->
    <form method="POST" action={pageHref ? `${pageHref}/suggest?/start` : undefined} class="actions">
      <input type="hidden" name="reason" value={note} />
      {#if note.trim() && pageHref}<button type="submit" class="btn btn-main">{w.suggestWithReason}</button>{/if}
      {#if pageHref}<a class="btn" href={pageHref}>{w.openPage}</a>{/if}
    </form>
  </section>

<style>
  .note > p { color: var(--text); }
  .quote { background: var(--surface); border: var(--hairline) solid var(--line); border-radius: var(--corner); padding: var(--space-3) var(--space-4); white-space: pre-wrap; margin-top: var(--space-2); }
  .note .actions { margin-top: var(--space-3); }
  strong[tabindex='-1']:focus { outline: none; }
  strong[tabindex='-1']:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
  @media (max-width: 699.98px) { .actions :global(.btn) { width: 100%; } }
</style>
