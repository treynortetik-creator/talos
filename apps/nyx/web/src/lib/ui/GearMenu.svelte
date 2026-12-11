<script lang="ts">
  // The gear: opens a small panel with Appearance (Dark or Light) and, on a phone, the way to Settings. Until the page has scripts it is the plain Settings link.
  import { onMount, tick } from 'svelte';
  import { W } from '#lib/words.ts';
  import { readTheme, setTheme, theme } from '#lib/theme.svelte.ts';
  import Icon from './Icon.svelte';

  let { id, current = false, withSettings = false }: { id: string; current?: boolean; withSettings?: boolean } = $props();
  let ready = $state(false);
  let open = $state(false);
  let root: HTMLElement | undefined = $state();
  let trigger: HTMLButtonElement | undefined = $state();

  onMount(() => {
    readTheme();
    ready = true;
  });

  async function toggle(): Promise<void> {
    open = !open;
    if (open) {
      await tick();
      root?.querySelector<HTMLInputElement>('input:checked')?.focus();
    }
  }
  // Focus moving to another element outside closes it. A null target does not: Safari does not focus a tapped radio or link, so its focusout has none, and closing then would drop the tap.
  const away = (e: FocusEvent) => { const to = e.relatedTarget as Node | null; if (open && to && !root?.contains(to)) open = false; };
  const keys = (e: KeyboardEvent) => { if (e.key === 'Escape' && open) { open = false; trigger?.focus(); } };
  const outside = (e: MouseEvent) => { if (open && !root?.contains(e.target as Node)) open = false; };
</script>

<svelte:window onclick={outside} />

{#if ready}
  <div class="gearmenu" bind:this={root} onfocusout={away} onkeydown={keys} role="presentation">
    <button type="button" class="gear" class:current bind:this={trigger} aria-label={W.nav.settings} aria-expanded={open} aria-controls={id} onclick={toggle}><Icon name="settings" size={24} /></button>
    <div class="menu" {id} hidden={!open}>
      <fieldset>
        <legend class="small-head">{W.theme.appearance}</legend>
        {#each [['dark', W.theme.dark], ['light', W.theme.light]] as const as [value, label] (value)}
          <label class="opt"><input type="radio" name="{id}-theme" {value} checked={theme.value === value} onchange={() => setTheme(value)} /><span>{label}</span></label>
        {/each}
      </fieldset>
      {#if withSettings}<a class="opt link" href="/settings" aria-current={current ? 'page' : undefined}>{W.nav.settings}</a>{/if}
    </div>
  </div>
{:else}
  <a class="gear" class:current href="/settings" aria-label={W.nav.settings} aria-current={current ? 'page' : undefined}><Icon name="settings" size={24} /></a>
{/if}

<style>
  .gearmenu { position: relative; }
  .gear { display: inline-flex; align-items: center; justify-content: center; width: var(--target); height: var(--target); padding: 0; background: none; border: 0; color: var(--text); border-radius: var(--corner); cursor: pointer; }
  .gear:hover { background: var(--surface); }
  .gear.current, .gear[aria-expanded='true'] { background: var(--lake-tint); color: var(--lake-on-tint); }
  .menu { position: absolute; right: 0; top: 100%; z-index: 20; min-width: calc(var(--target) * 4); padding: var(--space-2) var(--space-3); background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner); }
  .menu[hidden] { display: none; }
  fieldset { margin: 0; padding: 0; border: 0; min-width: 0; }
  legend { padding: var(--space-1) 0; }
  .opt { display: flex; align-items: center; gap: var(--space-3); min-height: var(--target); color: var(--text); cursor: pointer; }
  .link { text-decoration: none; border-top: var(--hairline) solid var(--line); font-weight: 700; }
  input { width: var(--icon); height: var(--icon); margin: 0; accent-color: var(--accent); }
</style>
