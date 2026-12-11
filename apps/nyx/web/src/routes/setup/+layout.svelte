<script lang="ts">
  import { page } from '$app/state';
  import { W } from '#lib/words.ts';
  import Logo from '#lib/ui/Logo.svelte';
  import StepsLine from '#lib/ui/StepsLine.svelte';

  let { children } = $props();
  const step = $derived(page.route.id === '/setup/questions' ? 2 : page.route.id === '/setup/check' ? 3 : page.route.id === '/setup/done' ? 4 : 1);
  // Anything gone wrong (signed out, the core down, a wrong shape) is its one line and nothing else: no steps, no brand.
  const failed = $derived(page.status >= 400);
  // "Set-up isn't ready yet" is one plain screen: the brand, and no steps to go through
  const plain = $derived(page.route.id === '/setup/not-ready');
</script>

{#if failed}
  <main id="content" class="alone" tabindex="-1">{@render children()}</main>
{:else}
  <div class="frame">
    <header class="brand"><Logo size={26} /><span>{W.brand}</span></header>
    <main id="content" tabindex="-1">
      {#if !plain}<StepsLine {step} />{/if}
      <div class="content">{@render children()}</div>
    </main>
  </div>
{/if}

<style>
  .alone { padding: var(--margin-top) var(--margin-side); }
  .frame { max-width: var(--setup-max); margin: 0 auto; box-sizing: content-box; padding: var(--margin-top) max(var(--margin-side), env(safe-area-inset-right)) var(--space-7) max(var(--margin-side), env(safe-area-inset-left)); }
  .brand { display: flex; align-items: center; gap: var(--space-2); min-height: var(--target); margin-bottom: var(--space-5); color: var(--text); font: 600 var(--t-inner)/var(--lh-inner) var(--font-read); }
  main:focus { outline: none; }
  .content { display: grid; gap: var(--space-4); justify-items: start; }
  .content > :global(*) { max-width: 100%; }
  @media (max-width: 699.98px) { .frame { padding-top: var(--space-4); } }
</style>
