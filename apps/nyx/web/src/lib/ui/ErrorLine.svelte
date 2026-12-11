<script lang="ts">
  // The line for what went wrong, in our words only. Signed out (or access turned off) is that line and nothing else, for the moment before the person is sent to /sign-in.
  import { page } from '$app/state';
  import { UNREACHABLE } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';
  let { bare = false }: { bare?: boolean } = $props();
  const line = $derived(page.status === 401 || page.status === 403 ? W.signedOut : page.status === 404 ? W.notFound : page.status === 503 || page.error?.message === UNREACHABLE ? W.unreachable : W.wentWrong);
</script>

<svelte:head><title>{line}{W.titleSuffix}</title></svelte:head>
{#if bare}
  <main id="content" class="alone">
    <h1 class="title">{line}</h1>
  </main>
{:else}
  <h1 class="title">{line}</h1>
{/if}

<style>
  .alone { padding: var(--margin-top) var(--margin-side); }
</style>
