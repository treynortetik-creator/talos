<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import ImportAfter from '#lib/ui/import/ImportAfter.svelte';
  import ImportCheck from '#lib/ui/import/ImportCheck.svelte';
  import { focusHeading } from '#lib/ui/import/focus.ts';

  let { data, form } = $props();

  // Each step's heading takes the focus when it arrives: a new screen, or the same one in a new state (committing, done).
  onMount(focusHeading);
  // A run that was being written and is waiting again: the commit did not come to anything (some batches may have been saved). The line goes with the next action
  // (a release, a cancel) or move (another list, another page of notes).
  let wasCommitting = $state(false);
  let failed = $state(false);
  $effect(() => {
    if (data.run.state === 'committing') wasCommitting = true;
    else if (data.run.state === 'previewed' && wasCommitting) {
      failed = true;
      wasCommitting = false;
    } else if (data.run.state !== 'previewed') wasCommitting = false;
  });
  let seenForm: unknown = null;
  let seenSearch = page.url.search;
  $effect(() => {
    const f = form;
    const q = page.url.search;
    if (f !== seenForm || q !== seenSearch) failed = false;
    seenForm = f;
    seenSearch = q;
  });
  const stage = $derived(`${data.run.id}:${data.run.state}`);
  let seen = '';
  $effect(() => {
    if (seen && seen !== stage) focusHeading();
    seen = stage;
  });
</script>

{#if data.run.state === 'previewed'}
  <ImportCheck run={data.run} zone={data.zone} now={data.now} show={data.show} items={data.items} nextCursor={data.nextCursor} held={data.held} heldMore={data.heldMore} failedCommit={failed} {form} />
{:else}
  <ImportAfter run={data.run} now={data.now} zone={data.zone} {form} />
{/if}
