<script lang="ts">
  // The page look for the two screens no board draws (Sign in, Choose a password): no shell, one column, a title, read text, and the same
  // field, button and link styles as the rest. Tokens only. 44 px targets and 16 px fields, so a phone neither zooms nor scrolls sideways.
  import type { Snippet } from 'svelte';
  import { W } from '#lib/words.ts';
  let { title, children }: { title: string; children: Snippet } = $props();
</script>

<svelte:head><title>{title}{W.titleSuffix}</title></svelte:head>
<main id="content" class="auth" tabindex="-1">
  <h1 class="title">{title}</h1>
  {@render children()}
</main>

<style>
  .auth { padding: var(--margin-top) max(var(--margin-side), env(safe-area-inset-right)) var(--space-7) max(var(--margin-side), env(safe-area-inset-left)); max-width: var(--form-max); display: grid; gap: var(--space-5); align-content: start; }
  .auth :global(.stack) { display: grid; gap: var(--space-4); max-width: var(--measure-text); }
  .auth :global(.field) { display: grid; gap: var(--space-2); }
  .auth :global(.field > label) { font: 700 var(--t-meta)/var(--lh-meta) var(--font-app); }
  .auth :global(.input) {
    width: 100%; min-width: 0; min-height: var(--field); padding: 0 var(--space-4); font: 400 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text);
    background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  .auth :global(.input[aria-invalid='true']) { border-color: var(--brick); border-width: var(--stroke); }
  .auth :global(.input:read-only) { background: var(--sunk); }
  .auth :global(.with-button) { display: flex; gap: var(--space-2); }
  .auth :global(.with-button .btn) { flex: none; }
  .auth :global(.alert) { padding: var(--space-3) var(--space-4); font: 700 var(--t-app)/var(--lh-app) var(--font-app); color: var(--brick); background: var(--brick-tint); border: var(--hairline) solid var(--brick-border); border-radius: var(--corner); }
  .auth :global(.alert:focus) { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
  @media (max-width: 699.98px) { .auth :global(.stack > .btn), .auth :global(.stack form > .btn) { width: 100%; } }
</style>
