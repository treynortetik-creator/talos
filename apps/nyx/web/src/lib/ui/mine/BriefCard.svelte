<script lang="ts">
  import type { BriefView } from '#lib/mine.ts';
  import { W } from '#lib/words.ts';
  import CopyBlock from '../CopyBlock.svelte';
  import Icon from '../Icon.svelte';
  import Ref from '../Ref.svelte';
  import Stars from '../Stars.svelte';

  // `heading` is h1 when the card is the whole page (an earlier brief); `make` is off there: there is nothing to make for a day that has gone.
  let { view, heading = 'h2', make = true }: { view: Exclude<BriefView, { kind: 'none' }>; heading?: 'h1' | 'h2'; make?: boolean } = $props();
</script>

{#if view.kind === 'arrived'}
  <section class="card panel" aria-labelledby="brief-h">
    <header class="night">
      <svelte:element this={heading} id="brief-h" class="section">{view.title}</svelte:element>
      <p class="meta">{view.header}</p>
      <Stars />
    </header>
    <ul class="sources">
      {#each view.sources as s}
        <li class:failed={!s.worked}>
          <Icon name={s.worked ? 'tick' : 'cross'} size={18} />
          <span>{s.text}
            {#if s.reconnect}
              <!-- Reconnecting happens in the assistant; the core has no call for it: drawn, but off. -->
              <button type="button" class="textlink textlink-brick tap" disabled>{s.reconnect}</button>
            {/if}
          </span>
        </li>
      {/each}
    </ul>
    {#each view.parts as p (p.name)}
      <section class="part" aria-labelledby={`part-${p.name}`}>
        <svelte:element this={heading === 'h1' ? 'h2' : 'h3'} id={`part-${p.name}`} class="small-head">{p.title}</svelte:element>
        <ul class="dots">
          {#each p.items as it, i (i)}
            <li class="brief-text">
              {it.text}
              {#if it.from}<Ref href={it.link} external class="from tap">{it.from}</Ref>{/if}
            </li>
          {/each}
        </ul>
      </section>
    {/each}
    {#if make}
      <div class="make">
        <CopyBlock lines={[W.briefRequest]} label={W.makeBrief} showText={false} />
        <p class="meta">{W.makeBriefNote}</p>
      </div>
    {/if}
  </section>
{:else}
  <section class="card panel" aria-labelledby="brief-h">
    <header class="gray">
      <h2 id="brief-h" class="section">{W.notArrivedTitle}</h2>
      <p class="meta">{view.when}</p>
    </header>
    <div class="body">
      {#if view.run}<p class="brief-text run">{view.run}</p>{/if}
      <p class="brief-text run">{W.makeBriefTime}</p>
      <div class="actions">
        <CopyBlock lines={[W.briefRequest]} label={W.makeBrief} showText={false} kind="main" />
        <!-- An earlier brief opens only on a tap, and this link must never preload (nothing in the app sets a preload): opening it marks it as read. -->
        {#if view.previous && view.previousDate}<a class="btn" href={`/brief/${view.previousDate}`}>{view.previous}</a>{/if}
      </div>
      <p class="meta">{W.notArrivedNote}</p>
    </div>
  </section>
{/if}

<style>
  .card { padding: 0; overflow: hidden; }
  header { position: relative; padding: var(--space-5) var(--panel-pad); }
  header :global(:is(h1, h2)) { margin: 0 !important; }
  .night { background: var(--night); color: var(--on-night); }
  .night .meta { color: var(--night-soft); }
  .gray { background: var(--sunk); border-bottom: var(--hairline) solid var(--line); }
  .sources { display: grid; gap: var(--space-2) var(--space-5); padding: var(--space-4) var(--panel-pad); font-size: var(--t-meta); line-height: var(--lh-meta); }
  @media (min-width: 700px) { .sources { grid-template-columns: 1fr 1fr; } }
  .sources li { display: flex; gap: var(--space-2); align-items: flex-start; color: var(--text); }
  .sources :global(svg) { flex: none; margin-top: var(--nudge); color: var(--lake); }
  .sources .failed, .sources .failed :global(svg) { color: var(--brick); }
  .sources .textlink { min-height: 0; padding-inline: 0; font: 700 var(--t-meta)/var(--lh-meta) var(--font-app); text-decoration: underline; }
  .sources .textlink:disabled { color: var(--off-text); }
  .part { margin: 0 var(--panel-pad); padding: var(--space-4) 0; border-top: var(--hairline) solid var(--line); }
  .part ul { margin-top: var(--space-3); display: grid; gap: var(--space-3); }
  .brief-text :global(.from) { font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--lake); }
  .brief-text :global(a.from) { text-decoration: underline; }
  .brief-text :global(span.from) { color: var(--text-quiet); }
  .part:last-child { padding-bottom: var(--panel-pad); }
  .make { margin: 0 var(--panel-pad); padding: var(--space-4) 0 var(--panel-pad); border-top: var(--hairline) solid var(--line); }
  .make .meta { margin-top: var(--space-3); }
  .body { padding: var(--panel-pad); display: grid; gap: var(--space-4); }
  .run { max-width: min(100%, var(--measure-text)); }
  @media (max-width: 699.98px) { .actions > :global(.btn), .actions > :global(.copy) { width: 100%; } }
</style>
