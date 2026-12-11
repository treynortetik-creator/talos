<script lang="ts">
  // The brand mark: a crescent on a rounded square. Its two colors are fixed (the same in both looks). Decoration; the name "Nyx" is always beside it.
  let { size = 26 }: { size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <rect width="24" height="24" rx="5.5" fill="var(--logo-tile)" />
  <path d="M16.6 13.9A5.6 5.6 0 1 1 10.2 7.1a4.6 4.6 0 0 0 6.4 6.8z" fill="var(--logo-moon)" />
</svg>
