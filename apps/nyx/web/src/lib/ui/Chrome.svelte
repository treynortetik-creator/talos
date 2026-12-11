<script lang="ts">
  // The shell: a list on the left on a computer; a top bar and five tabs on a phone. The order never changes.
  import type { Snippet } from 'svelte';
  import { navigating, page } from '$app/state';
  import { PLACES, TOOLS, currentFor, type PlaceKind } from '#lib/nav.ts';
  import { W } from '#lib/words.ts';
  import type { PublicShell } from '#lib/server/types.ts';
  import GearMenu from './GearMenu.svelte';
  import Logo from './Logo.svelte';
  import Icon from './Icon.svelte';
  import Loading from './Loading.svelte';
  import PlaceMark from './PlaceMark.svelte';

  let { shell, pagePlace = null, reviewsOn = true, graphOn = true, children }: { shell: PublicShell | null; pagePlace?: PlaceKind | null; reviewsOn?: boolean; graphOn?: boolean; children: Snippet } = $props();
  const cur = (href: string) => currentFor(href, page.url.pathname, pagePlace);
  const count = $derived(shell?.reviewsWaiting ?? 0);
  // Reviews can be turned off for the whole app (NYX_REVIEWS): its link and its count go, on the side list and on the phone's tabs. Explore likewise (NYX_GRAPH).
  const tools = $derived(TOOLS.filter((t) => (reviewsOn || t.href !== '/reviews') && (graphOn || t.href !== '/explore')));
  // the phone's tabs are the three places, Search and Reviews: Explore is the icon in the top bar, beside the gear
  const tabs = $derived([...PLACES, ...tools.filter((t) => t.href === '/search' || t.href === '/reviews')]);
</script>

<a class="skip" href="#content">{W.skipToContent}</a>
<div class="shell">
  <div class="sidecol">
    <nav class="side" aria-label={W.nav.main}>
      <div class="sidehead"><a class="brand" href="/"><Logo size={26} /><span>{W.brand}</span></a><GearMenu id="gear-side" /></div>
      <ul class="group">
        {#each PLACES as p (p.href)}
          <li><a href={p.href} class="item" aria-current={cur(p.href)}><PlaceMark kind={p.mark} /><span>{p.label}</span></a></li>
        {/each}
      </ul>
      <hr />
      <ul class="group">
        {#each tools as t (t.href)}
          <li>
            <a href={t.href} class="item" aria-current={cur(t.href)}>
              <span class:review={t.icon === 'reviews'}><Icon name={t.icon} size={22} /></span><span>{t.label}</span>
              {#if t.icon === 'reviews' && count > 0}<b class="count chip chip-pending"><span class="sr-only"> </span>{count}</b>{/if}
            </a>
          </li>
        {/each}
      </ul>
      {#if shell}
        <p class="who meta">{shell.person.name}<br />{W.companyTeamLine(shell.company, shell.team)}</p>
      {/if}
    </nav>
  </div>

  <div class="col">
    <header class="top">
      <a class="brand" href="/"><Logo size={26} /><span>{W.brand}</span></a>
      <div class="topicons">
        {#if graphOn}<a class="explore" href="/explore" aria-label={W.nav.explore} aria-current={cur('/explore')}><Icon name="explore" size={24} /></a>{/if}
        <GearMenu id="gear-top" current={cur('/settings') !== undefined} withSettings />
      </div>
    </header>
    <main id="content" tabindex="-1">
      <!-- Going to another page: the same loading words with the same still bars, beside the page being left. That page stays in place
           (hidden, so nothing reads it out), which keeps its height and so where Back lands. -->
      {#if navigating.to}<div class="moving"><Loading /></div>{/if}
      <div class="content" class:away={navigating.to !== null}>{@render children()}</div>
    </main>
    <nav class="tabs" class:four={!reviewsOn} aria-label={W.nav.main}>
      {#each tabs as t (t.href)}
        <a href={t.href} aria-current={cur(t.href)}>
          {#if 'mark' in t}<PlaceMark kind={t.mark} />{:else}<span class:review={t.icon === 'reviews'}><Icon name={t.icon} size={24} /></span>{/if}
          <span>{t.href === '/reviews' ? W.reviewsTab(count) : t.label}</span>
        </a>
      {/each}
    </nav>
  </div>
</div>

<style>
  .skip { position: absolute; left: -999rem; }
  .skip:focus { left: var(--space-2); top: var(--space-2); z-index: 10; padding: var(--space-2) var(--space-4); background: var(--surface); border-radius: var(--corner); }
  .shell { min-height: 100dvh; display: grid; grid-template-columns: 1fr; }
  .away { visibility: hidden; }
  /* While moving, the loading line is in view whatever the scroll: it holds just under the top bar (phone) or the top of the window (computer) */
  .moving { position: sticky; top: var(--space-2); z-index: 4; height: 0; }
  /* (no height of its own: the page being left keeps its place and its scroll) */
  .moving > :global(.loading) { position: absolute; left: 0; right: 0; top: 0; }
  .col { display: flex; flex-direction: column; min-height: 100dvh; min-width: 0; }
  main { flex: 1; padding: var(--margin-top) max(var(--margin-side), env(safe-area-inset-right)) var(--space-7) max(var(--margin-side), env(safe-area-inset-left)); }
  .brand { display: inline-flex; align-items: center; gap: var(--space-2); min-height: var(--target); color: var(--text); text-decoration: none; font: 600 var(--t-inner)/var(--lh-inner) var(--font-read); }
  .brand:hover { color: var(--text); }
  .review { display: inline-flex; color: var(--review); }
  .topicons { display: flex; align-items: center; }
  .explore { display: inline-flex; align-items: center; justify-content: center; width: var(--target); height: var(--target); color: var(--text); border-radius: var(--corner); }
  .explore:hover { background: var(--surface); color: var(--text); }
  .explore[aria-current] { background: var(--lake-tint); color: var(--lake-on-tint); }

  /* Computer: the side list, its background as tall as the page */
  .sidecol { display: none; }
  @media (min-width: 700px) {
    .shell { grid-template-columns: var(--side-list) 1fr; }
    .sidecol { display: block; background: var(--sunk); border-right: var(--hairline) solid var(--line); }
    .side { display: flex; flex-direction: column; position: sticky; top: 0; height: 100dvh; overflow-y: auto; padding: var(--space-5) var(--space-4); }
    .sidehead { display: flex; align-items: center; justify-content: space-between; margin-bottom: var(--space-4); }
    .side .brand { padding: 0 var(--space-3); min-height: var(--target); }
    .group { display: grid; gap: var(--space-1); }
    .item {
      display: flex; align-items: center; gap: var(--space-3); min-height: var(--target); padding: 0 var(--space-3);
      border: var(--hairline) solid transparent; border-radius: var(--corner); color: var(--text); text-decoration: none;
    }
    .item:hover { background: var(--surface); color: var(--text); }
    .item[aria-current] { background: var(--surface); border-color: var(--line); font-weight: 700; }
    .count { margin-left: auto; font-weight: 700; }
    hr { border: 0; border-top: var(--hairline) solid var(--line); margin: var(--space-4) var(--space-3); width: auto; }
    .who { margin-top: var(--space-5); padding: 0 var(--space-3); }
    .top, .tabs { display: none; }
  }

  /* Phone: top bar and tabs */
  @media (max-width: 699.98px) {
    main { padding-top: var(--margin-top); padding-bottom: var(--space-6); }
    .moving { top: calc(var(--tab-height) + var(--space-2)); }
    .top {
      position: sticky; top: 0; z-index: 5; display: flex; align-items: center; justify-content: space-between;
      min-height: var(--tab-height); padding: 0 max(var(--space-4), env(safe-area-inset-right)) 0 max(var(--space-4), env(safe-area-inset-left));
      background: var(--sunk); border-bottom: var(--hairline) solid var(--line);
    }
    .tabs {
      position: sticky; bottom: 0; z-index: 5; display: grid; grid-template-columns: repeat(5, 1fr); gap: var(--space-1);
      padding: var(--space-1) var(--space-2) calc(var(--space-1) + env(safe-area-inset-bottom)); background: var(--surface); border-top: var(--hairline) solid var(--line);
    }
    .tabs a {
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--nudge); min-height: var(--tab-height); border-radius: var(--corner);
      color: var(--text); text-decoration: none; font: 400 var(--t-tab)/var(--lh-tab) var(--font-app); text-align: center;
    }
    .tabs.four { grid-template-columns: repeat(4, 1fr); }
    .tabs a[aria-current] { background: var(--lake-tint); color: var(--lake-on-tint); font-weight: 700; }
  }
</style>
