<script lang="ts">
  // A link, or, with no address to go to, the same words as plain text (nothing to tap, nothing for a screen reader to offer).
  import type { Snippet } from 'svelte';

  let { href, class: cls = '', external = false, children }: { href: string | null; class?: string; external?: boolean; children: Snippet } = $props();
</script>

{#if href}
  <a {href} class={cls} rel={external ? 'noopener noreferrer' : undefined}>{@render children()}</a>
{:else}
  <span class={cls}>{@render children()}</span>
{/if}
