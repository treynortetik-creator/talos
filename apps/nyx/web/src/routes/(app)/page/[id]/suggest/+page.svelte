<script lang="ts">
  import SuggestForm from '#lib/ui/SuggestForm.svelte';

  let { data, form } = $props();
</script>

<!-- One screen per page: going from one to the next (Next review) is a new screen, with none of the last one's state -->
{#key data.page.id}
  <SuggestForm {data} {form} deviceKey={data.deviceKey} />
{/key}
