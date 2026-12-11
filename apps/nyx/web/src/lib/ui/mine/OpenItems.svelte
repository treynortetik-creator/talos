<script lang="ts">
  import type { MineView } from '#lib/mine.ts';
  import { W } from '#lib/words.ts';
  let { items }: { items: MineView['openItems'] } = $props();
</script>

<section class="panel" aria-labelledby="items-h">
  <h2 id="items-h" class="section">{W.sections.openItems}</h2>
  <ul class="rows">
    {#each items as it}
      <li>
        <!-- Ticking comes with the other writes: the box is drawn as it is, and off. It always shows the item's true state. -->
        <label>
          <input type="checkbox" disabled checked={it.done} />
          <span><span class="text">{it.text}</span>{#if it.line}<span class="meta">{it.line}</span>{/if}</span>
        </label>
      </li>
    {/each}
  </ul>
</section>

<style>
  .rows { margin-bottom: var(--space-4); }
  label { display: flex; gap: var(--space-3); padding: var(--space-3) 0; min-height: var(--target); }
  /* The box and its tick are drawn with borders, so both stay visible in forced colors */
  input { appearance: none; position: relative; flex: none; width: var(--space-5); height: var(--space-5); margin: 0; background: var(--surface); border: var(--stroke) solid var(--edge); border-radius: var(--corner-label); }
  input:disabled { background: var(--sunk); }
  input:checked { background: var(--lake); border-color: var(--lake); }
  input:checked::after { content: ''; position: absolute; left: var(--space-2); top: var(--space-1); width: var(--space-2); height: var(--space-3); border: solid var(--on-lake); border-width: 0 var(--stroke) var(--stroke) 0; transform: rotate(45deg); }
  @media (forced-colors: active) {
    input, input:checked { border-color: ButtonText; background: Canvas; }
    input:checked::after { border-color: ButtonText; }
  }
  label > span { display: grid; }
  .text { color: var(--text); }
</style>
