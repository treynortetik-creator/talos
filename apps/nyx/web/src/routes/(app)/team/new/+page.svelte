<script lang="ts">
  import NewPageForm from '#lib/ui/NewPageForm.svelte';

  let { data, form } = $props();
</script>

<NewPageForm data={{ ...data, deviceKey: data.deviceKey }} {form} />
