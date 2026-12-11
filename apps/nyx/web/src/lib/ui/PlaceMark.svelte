<script lang="ts">
  // Thin moon = Mine, half = My team, full = Company. Always placed next to its name, never alone.
  let { kind, size = 24 }: { kind: 'mine' | 'team' | 'company'; size?: number } = $props();
</script>

<svg class={kind} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  {#if kind === 'company'}
    <circle cx="12" cy="12" r="9" fill="currentColor" />
  {:else}
    <circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" stroke-width="2.6" />
    {#if kind === 'team'}
      <path d="M12 3.8a8.2 8.2 0 0 1 0 16.4z" fill="currentColor" />
    {:else}
      <path d="M12 3.8a8.2 8.2 0 0 1 0 16.4a4.6 8.2 0 0 0 0-16.4z" fill="currentColor" />
    {/if}
  {/if}
</svg>

<style>
  /* Each place has its color; the moon shapes are the same as ever */
  .mine { color: var(--me-fg); }
  .team { color: var(--team-fg); }
  .company { color: var(--org-fg); }
</style>
