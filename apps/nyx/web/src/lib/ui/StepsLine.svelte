<script lang="ts">
  // "1. Connect  2. Questions  3. Check": a line of three, the steps reached filled, the one you are on in bold. The set-up's words are the default;
  // another flow (the import: "1. Choose  2. Check  3. Done") brings its own.
  import { W } from '#lib/words.ts';
  // `step` 4 is the Saved screen: all three reached, none current.
  let { step, steps = W.setup.steps, label = W.setup.stepsLabel, doneWord = W.setup.stepDone }: { step: 1 | 2 | 3 | 4; steps?: readonly string[]; label?: string; doneWord?: string } = $props();
</script>

<ol class="track" aria-label={label}>
  {#each steps as name, i (name)}
    <li class:reached={i < step} aria-current={i + 1 === step ? 'step' : undefined}>{name}{#if i + 1 < step}<span class="sr-only">, {doneWord}</span>{/if}</li>
  {/each}
</ol>

<style>
  .track { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--space-3); margin-bottom: var(--space-5); }
  li { padding-top: var(--space-2); border-top: var(--space-1) solid var(--loading-bar); font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text-quiet); }
  li.reached { border-top-color: var(--lake); }
  li[aria-current] { font-weight: 700; color: var(--text); }
  /* The reached bar is told by colour alone otherwise: in forced colors the bar is the text colour, and the step you are on is also underlined. */
  @media (forced-colors: active) {
    li { border-top-color: GrayText; }
    li.reached { border-top-color: Highlight; border-top-width: calc(var(--space-1) * 2); }
    li[aria-current] { text-decoration: underline; }
  }
</style>
