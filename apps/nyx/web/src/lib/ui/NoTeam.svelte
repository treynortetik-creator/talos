<script lang="ts">
  // A person in no team has no team list: the plainest short words, and the way back to Mine.
  import { W } from '#lib/words.ts';
</script>

<div class="no-team">
  <h1 class="title">{W.titles.team}</h1>
  <section class="panel" aria-labelledby="no-team-h">
    <h2 id="no-team-h" class="section">{W.team.noTeamTitle}</h2>
    <p class="read">{W.team.noTeamBody}</p>
    <a class="btn" href="/">{W.team.empty.backToMine}</a>
  </section>
</div>

<style>
  .no-team { max-width: var(--content-max); display: grid; gap: var(--space-4); }
  .panel { display: grid; gap: var(--space-3); justify-items: start; }
  @media (max-width: 699.98px) { .panel .btn { width: 100%; } }
</style>
