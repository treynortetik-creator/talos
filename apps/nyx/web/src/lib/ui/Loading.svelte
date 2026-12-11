<script lang="ts">
  // "Getting your pages" with still gray bars (no motion); after 5 seconds the line says "Still getting your pages".
  // The words are also said by the one permanent status line (ui.status); this element is only what is seen.
  import { onMount } from 'svelte';
  import { ui } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  let slow = $state(false);
  onMount(() => {
    // (only in the browser: on the server this state would be shared by every request)
    ui.waiting++;
    ui.status = W.loading;
    const t = setTimeout(() => {
      slow = true;
      ui.status = W.stillLoading;
    }, 5000);
    return () => {
      clearTimeout(t);
      // the last loading line to go takes its words with it, unless something else (an arrival, an error) has been said since
      if (--ui.waiting <= 0 && (ui.status === W.loading || ui.status === W.stillLoading)) ui.status = '';
    };
  });
</script>

<div class="panel loading">
  <p class="quiet loading-line">{slow ? W.stillLoading : W.loading}</p>
  <div class="bars" aria-hidden="true"><i></i><i></i><i></i></div>
</div>

<style>
  .bars { display: grid; gap: var(--space-3); margin-top: var(--space-4); }
  i { display: block; height: var(--space-3); border-radius: var(--corner-label); background: var(--loading-bar); width: 70%; }
  i:nth-child(2) { width: 100%; }
  i:nth-child(3) { width: 55%; }
</style>
