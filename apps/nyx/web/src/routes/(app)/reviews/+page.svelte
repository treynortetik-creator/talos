<script lang="ts">
  import ReviewsBoard from '#lib/ui/ReviewsBoard.svelte';

  let { data, form } = $props();
</script>

<ReviewsBoard {data} {form} zone={data.shell.zone} team={data.shell.team || data.shell.company} />
