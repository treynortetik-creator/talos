<script lang="ts">
  import SuggestionView from '#lib/ui/SuggestionView.svelte';

  let { data, form } = $props();
</script>

<!-- One screen per proposal: going from one to the next (Next review) is a new screen, with none of the last one's state -->
{#key data.view.proposal.id}
  <SuggestionView {data} {form} deviceKey={data.deviceKey} zone={data.shell.zone} />
{/key}
