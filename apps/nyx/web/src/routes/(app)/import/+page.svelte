<script lang="ts">
  import ImportChoose from '#lib/ui/import/ImportChoose.svelte';

  let { data, form } = $props();
</script>

<ImportChoose {data} {form} />
