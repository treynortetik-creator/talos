<script lang="ts">
  // One older version next to the page now: the legend and the change (crossed out and underlined, and said in words to a screen reader), then what the person may
  // do about it. A page of mine, or a shared page the person may decide on, can bring it back (a question first, and Enter never answers it); everyone else is
  // sent to Suggest, which starts with its words.
  import { enhance } from '$app/forms';
  import { unifiedPanels } from '#lib/diffview.ts';
  import { historyHref } from '#lib/history.ts';
  import type { VersionView } from '#lib/server/types-history.ts';
  import { W } from '#lib/words.ts';
  import ChangeView from '../ChangeView.svelte';
  import type { createSender } from '../sender.svelte.ts';

  type Sender = ReturnType<typeof createSender>;
  type Props = { view: VersionView; pageId: string; mode: 'mine' | 'owner' | 'curator' | 'member' | 'reader'; confirm: boolean; base: number; token: string; cursor: string | null; from: number; heads: [string, string]; sentence: string; sender: Sender; query: string };
  let { view, pageId, mode, confirm, base, token, cursor, from, heads, sentence, sender, query }: Props = $props();
  const w = W.history;
  const n = $derived(view.version.version);
  const panels = $derived(unifiedPanels(view.diffText));
  const drawn = $derived('tooLarge' in panels ? ('tooLarge' as const) : panels);
  const words = $derived(view.diffText !== '');
  const differs = $derived(words || view.fields.length > 0);
  // what each person can do: a page of mine, and a shared page for its owner or a curator, take any difference (the core puts every field back); Suggest starts with the words
  const brings = $derived(mode === 'mine' || mode === 'owner' || mode === 'curator');
  const can = $derived(brings ? differs : mode === 'member' ? words : false);
  const notice = $derived(!differs || (mode === 'member' && !words) ? w.same : '');
</script>

<section class="compare" aria-labelledby="cmp-h">
  <h2 id="cmp-h" class="head">{w.nextTo(sentence)}</h2>
  {#if differs}
    <ChangeView panels={drawn} left={heads[0]} right={heads[1]} fields={view.fields} legend={w.legend} ids={['cmp-l', 'cmp-r']} />
  {/if}
  {#if notice}<p class="read">{notice}</p>{/if}

  {#if can && mode === 'member'}
    <a class="btn btn-main" href={`/page/${pageId}/suggest?from=${n}`}>{w.suggestBack}</a>
  {:else if can && confirm}
    <form method="POST" action={`?/stay${query}`} use:enhance={sender.submit} class="note note-amber" aria-labelledby="confirm-h">
      <input type="hidden" name="token" value={token} />
      <input type="hidden" name="n" value={n} />
      <input type="hidden" name="base_version" value={base} />
      <!-- the form's first button (Enter presses it): hidden, and it sends nothing -->
      <button type="submit" class="default-btn" formaction={`?/stay${query}`} tabindex="-1" aria-hidden="true" disabled={sender.busy}></button>
      <!-- svelte-ignore a11y_autofocus -->
      <strong id="confirm-h" tabindex="-1" autofocus>{w.confirmTitle(sentence)}</strong>
      <p>{w.confirmBody}</p>
      <div class="actions">
        <button type="submit" class="btn btn-main" formaction={`?/bring${query}`} disabled={sender.busy} aria-busy={sender.busy ? 'true' : undefined}>{w.yes}</button>
        <a class="btn" href={historyHref(pageId, { cursor, from, v: n })}>{w.leave}</a>
      </div>
    </form>
  {:else if can}
    {#if mode === 'curator'}<p class="read">{w.curator}</p>{:else if mode === 'owner'}<p class="read">{w.owner}</p>{/if}
    <a class="btn btn-main" href={historyHref(pageId, { cursor, from, v: n, confirm: true })}>{w.bring}</a>
  {/if}
</section>

<style>
  .compare { display: grid; gap: var(--space-4); align-content: start; justify-items: start; min-width: 0; }
  .compare > :global(*) { max-width: 100%; }
  .compare :global(.two), .compare :global(.panel), .compare :global(.meta) { justify-self: stretch; }
  .head { font: 700 var(--t-small-head)/var(--lh-small-head) var(--font-app); }
  .note { justify-self: stretch; display: grid; gap: var(--space-2); }
  .note > p { color: var(--text); }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-4); align-items: center; margin-top: var(--space-2); }
  .default-btn { display: none; }
  @media (max-width: 699.98px) { .actions .btn, .compare > .btn { width: 100%; } }
  strong[tabindex='-1']:focus { outline: none; }
  strong[tabindex='-1']:focus-visible { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
</style>
