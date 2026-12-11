<script lang="ts">
  // The shape of a place in the graph: a disc for Mine, a rounded square for My team, a ring-cut disc for the Company, so the places differ without colour.
  // The colour is the place's token; the shape is drawn the same here as on the graph.
  let { kind, size = 20 }: { kind: 'mine' | 'team' | 'company'; size?: number } = $props();
</script>

<svg class={kind} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  {#if kind === 'team'}
    <rect x="2.5" y="2.5" width="19" height="19" rx="5" fill="currentColor" />
  {:else}
    <circle cx="12" cy="12" r="10.5" fill="currentColor" />
    {#if kind === 'company'}<circle cx="12" cy="12" r="7.5" fill="none" stroke="var(--bg)" stroke-width="1.6" />{/if}
  {/if}
</svg>

<style>
  .mine { color: var(--me-fg); }
  .team { color: var(--accent); }
  .company { color: var(--org-fg); }
</style>
