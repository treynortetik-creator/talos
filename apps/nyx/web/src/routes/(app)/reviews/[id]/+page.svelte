<script lang="ts">
  import ReviewView from '#lib/ui/ReviewView.svelte';

  let { data, form } = $props();
</script>

<!-- One screen per proposal: going from one to the next (Next review) is a new screen, with none of the last one's state -->
{#key data.view.proposal.id}
  <ReviewView {data} {form} deviceKey={data.deviceKey} zone={data.shell.zone} />
{/key}
