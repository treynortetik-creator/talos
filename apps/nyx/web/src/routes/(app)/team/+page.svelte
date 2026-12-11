<script lang="ts">
  import { W } from '#lib/words.ts';
  import PlaceList from '#lib/ui/PlaceList.svelte';
  import NoTeam from '#lib/ui/NoTeam.svelte';

  let { data } = $props();
</script>

<svelte:head><title>{W.titles.team}{W.titleSuffix}</title></svelte:head>

{#if data.screen === 'list'}
  <PlaceList view={data.view} q={data.q} filter={data.filter} sent={data.sent} />
{:else}
  <NoTeam />
{/if}
