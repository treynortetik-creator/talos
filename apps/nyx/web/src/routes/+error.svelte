<script lang="ts">
  import { page } from '$app/state';
  import { UNREACHABLE, ui } from '#lib/ui.svelte.ts';
  import Chrome from '#lib/ui/Chrome.svelte';
  import ErrorLine from '#lib/ui/ErrorLine.svelte';

  // A move inside the app that failed for lack of a network: the shell this tab already has stays around the line, with its navigation.
  // (Anything else that fails this high up is only the line, as the signed-out page is.)
  const inShell = $derived(page.error?.message === UNREACHABLE && ui.shell !== null);
</script>

{#if inShell}
  <Chrome shell={ui.shell}><ErrorLine /></Chrome>
{:else}
  <ErrorLine bare />
{/if}
