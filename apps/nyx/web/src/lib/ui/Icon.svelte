<script lang="ts">
  type Name = 'search' | 'explore' | 'reviews' | 'settings' | 'back' | 'tick' | 'cross';
  let { name, size = 24 }: { name: Name; size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
  {#if name === 'search'}
    <circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5.5 5.5" />
  {:else if name === 'explore'}
    <circle cx="6" cy="7" r="2.2" /><circle cx="18" cy="8" r="2.2" /><circle cx="12" cy="18" r="2.2" /><path d="M8 7.4l8 .5M7 9l4 7M17 10l-4 6" />
  {:else if name === 'reviews'}
    <rect x="4" y="4" width="16" height="16" rx="2.5" /><path d="M8.3 12.2l2.7 2.7 4.7-5.3" />
  {:else if name === 'settings'}
    <path d="M4 8h8M18 8h2M4 16h2M12 16h8" /><circle cx="15" cy="8" r="2.2" /><circle cx="9" cy="16" r="2.2" />
  {:else if name === 'back'}
    <path d="M14.5 6l-6 6 6 6" />
  {:else if name === 'tick'}
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  {:else}
    <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
  {/if}
</svg>
