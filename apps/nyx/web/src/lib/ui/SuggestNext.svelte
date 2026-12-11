<script lang="ts">
  // "What happens next", in the owner's, the curator's and everyone else's words (UI-SPEC section 5, "Suggest a change.").
  import { W } from '#lib/words.ts';

  let { mode, team, owner, curators }: { mode: 'owner' | 'curator' | 'member'; team: string; owner: string | null; curators: string[] } = $props();
  const w = W.suggest;
  const who = $derived(owner ?? 'The owner');
</script>

<section class="panel next" aria-labelledby="next-h">
  <h2 id="next-h" class="section">{w.next}</h2>
  {#if mode === 'member'}
    <ol class="steps">
      <li><span class="n" aria-hidden="true">1</span><p>{w.memberOne(who, curators)}</p></li>
      <li><span class="n" aria-hidden="true">2</span><p>{w.memberTwo}</p></li>
      <li><span class="n" aria-hidden="true">3</span><p>{w.memberThree}</p></li>
    </ol>
  {:else}
    <p>{mode === 'owner' ? w.owner : w.curator(team)}</p>
    <ol class="steps">
      <li><span class="n" aria-hidden="true">1</span><p><strong>{w.approveBold}</strong>{mode === 'owner' ? w.approveOwner : w.approveCurator(who)}</p></li>
      {#if mode === 'curator'}<li><span class="n" aria-hidden="true">2</span><p><strong>{w.sendBold(who)}</strong>{w.sendBody()}</p></li>{/if}
    </ol>
  {/if}
</section>

<style>
  .next { display: grid; gap: var(--space-3); }
  .steps { display: grid; gap: var(--space-3); list-style: none; padding: 0; margin: 0; }
  .steps li { display: grid; grid-template-columns: var(--space-5) 1fr; gap: var(--space-3); align-items: start; }
  .n { display: inline-flex; align-items: center; justify-content: center; width: var(--space-5); height: var(--space-5); border: var(--hairline) solid var(--edge); border-radius: 50%; font: 700 var(--t-meta)/1 var(--font-app); }
</style>
