<script lang="ts">
  import { W } from '#lib/words.ts';
  const n = W.setup.notReady;
</script>

<svelte:head><title>{n.title}{W.titleSuffix}</title></svelte:head>

<h1 class="title">{n.title}</h1>
<p class="line">{n.body}</p>
<a class="btn btn-main" href="/">{n.goToMine}</a>
