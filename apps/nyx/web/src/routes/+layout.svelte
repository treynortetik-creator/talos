<script lang="ts">
  import '#lib/tokens.css';
  import '#lib/base.css';
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import { leaveSignedOut, ui } from '#lib/ui.svelte.ts';

  let { children } = $props();
  // a signed-out line shown for one page does not follow the person to the next
  afterNavigate(({ type }) => {
    ui.signedOut = false;
    // A move inside the app that met signed out or no access (the router got it as data, so nothing was loaded whole): the whole /sign-in page replaces this one.
    // (A page request that was signed out was already sent there by the server.)
    if (type !== 'enter' && (page.status === 401 || page.status === 403)) leaveSignedOut();
  });
</script>

<!-- the one permanent live region: what is being waited for, what has arrived, what went wrong -->
<p class="sr-only" role="status">{ui.status}</p>
{@render children()}
