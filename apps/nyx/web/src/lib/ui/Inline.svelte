<script lang="ts">
  // Builds elements from the parsed tree. Never {@html}: whatever a page contains is text.
  import type { Inline as Node } from '#lib/richtext.ts';
  import Self from './Inline.svelte';
  let { nodes }: { nodes: Node[] } = $props();
</script>

{#each nodes as n, i (i)}{#if n.t === 'text'}{n.v}{:else if n.t === 'bold'}<strong><Self nodes={n.c} /></strong>{:else}<a href={n.href} rel={n.page ? undefined : 'noopener noreferrer'}><Self nodes={n.c} /></a>{/if}{/each}
