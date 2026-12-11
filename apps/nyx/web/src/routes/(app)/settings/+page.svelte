<script lang="ts">
  import { W } from '#lib/words.ts';
</script>

<svelte:head><title>{W.titles.settings}{W.titleSuffix}</title></svelte:head>

<h1 class="title">{W.titles.settings}</h1>

<!-- Only the one sentence the set-up notes put here: the rest of Settings is not built yet. -->
<section class="panel canread" aria-labelledby="read-h">
  <h2 id="read-h" class="section">{W.setup.connect.canRead}</h2>
  <p class="quiet">{W.claudeCodeNote}</p>
</section>

<!-- Bring in a folder of notes or a zip: the guided import. -->
<section class="panel import" aria-labelledby="import-h">
  <h2 id="import-h" class="sr-only">{W.import.name}</h2>
  <a class="entry" href="/import"><strong>{W.import.name}</strong><span class="meta">{W.import.hint}</span></a>
</section>

<style>
  .import { max-width: var(--form-max); margin-top: var(--space-4); padding: 0; }
  .entry { display: grid; gap: var(--space-1); padding: var(--space-3) var(--panel-pad); min-height: var(--target); color: var(--text); text-decoration: none; }
  .entry:hover strong { text-decoration: underline; }
  .canread { max-width: var(--form-max); margin-top: var(--space-5); }
</style>
