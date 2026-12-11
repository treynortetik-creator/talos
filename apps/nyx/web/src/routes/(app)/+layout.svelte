<script lang="ts">
  import { onMount } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import { forget } from '#lib/choosepw.ts';
  import { sendZoneOnce } from '#lib/zone.ts';
  import { ui } from '#lib/ui.svelte.ts';
  import Chrome from '#lib/ui/Chrome.svelte';

  let { data, children } = $props();
  // Signed out is the line and nothing else: no shell around it. (From the server it arrives as an error and this layout does not even load;
  // this covers an answer that came back signed out after the page had begun.)
  const signedOut = $derived(page.status === 401 || page.status === 403 || ui.signedOut);

  $effect(() => {
    ui.shell = data.shell; // (kept for a move that fails for lack of a network)
    ui.historyOn = data.historyOn;
  });

  // The first signed-in page: the link's secret kept for the choose-password page is gone. And a zone that was never set is set, once, from the browser.
  onMount(() => {
    forget();
    void sendZoneOnce(data.shell.zoneSet, () => invalidateAll());
  });
</script>

{#if signedOut}
  <main id="content" class="alone" tabindex="-1">{@render children()}</main>
{:else}
  <Chrome shell={data.shell} pagePlace={page.data.page?.place ?? null} reviewsOn={data.reviewsOn} graphOn={data.graphOn}>{@render children()}</Chrome>
{/if}

<style>
  .alone { padding: var(--margin-top) var(--margin-side); }
</style>
