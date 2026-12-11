<script lang="ts">
  import { W } from '#lib/words.ts';
  import ExploreTree from '#lib/ui/ExploreTree.svelte';

  let { data } = $props();
</script>

<svelte:head><title>{W.titles.explore}{W.titleSuffix}</title></svelte:head>

<ExploreTree view={data.view} q={data.q} graphHref="/explore/graph" />
