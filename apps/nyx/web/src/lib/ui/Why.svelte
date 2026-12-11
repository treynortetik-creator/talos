<script lang="ts">
  // "Why:" and "From:" under a change: the reason, and where it comes from (a link only when it is a real https address), and the review day when there is one.
  import { formatDay } from '#lib/dates.ts';
  import { httpsOnly } from '#lib/richtext.ts';
  import { W } from '#lib/words.ts';
  import Ref from './Ref.svelte';

  let { reason, source, reviewBy = null, why = W.review.why, from = W.review.from }: { reason: string; source: { text: string; link: string | null; date: string }; reviewBy?: string | null; why?: string; from?: string } = $props();
</script>

<div class="why">
  <p class="read"><strong>{why}</strong> <bdi>{reason}</bdi></p>
  <p class="read"><strong>{from}</strong> <Ref href={httpsOnly(source.link)} external class="src"><bdi>{source.text}</bdi></Ref>, <time>{formatDay(source.date)}</time></p>
  {#if reviewBy}<p class="read"><strong>{W.facts.reviewBy}:</strong> <time>{formatDay(reviewBy)}</time></p>{/if}
</div>

<style>
  .why { display: grid; gap: var(--space-2); }
  .why p { white-space: pre-wrap; }
</style>
