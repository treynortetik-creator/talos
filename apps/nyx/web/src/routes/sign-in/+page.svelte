<script lang="ts">
  import { onMount } from 'svelte';
  import { forget } from '#lib/choosepw.ts';
  import { W } from '#lib/words.ts';
  import AuthPage from '#lib/ui/AuthPage.svelte';

  let { data } = $props();
  const w = W.signIn;
  // Without script the page still signs in; the Show/Hide button only exists once there is script to run it.
  let ready = $state(false);
  let shown = $state(false);
  let alertLine: HTMLElement | undefined = $state();
  const provider = $derived(data.org ? '/auth/oidc' : '/auth/google');
  const google = $derived(data.returnTo ? `${provider}?return_to=${encodeURIComponent(data.returnTo)}` : provider);

  onMount(() => {
    ready = true;
    forget(); // a link's secret from choosing a password is gone once the person is here
    alertLine?.focus();
  });
</script>

<AuthPage title={w.title}>
  <div class="stack">
    <a class="btn" href={google} data-sveltekit-reload>{data.org ? 'Sign in with company SSO' : w.google}</a>
    {#if data.org && data.error}<p class="alert" role="alert">{w.errors[data.error]}</p>{/if}
    {#if !data.org}
    <p class="read quiet">{w.adminLink}</p>
    <!-- A plain form post to the edge, form-encoded: nothing is ever put in a URL, and nothing typed is kept. -->
    <form method="post" action="/auth/password" class="stack">
      {#if data.error}<p id="signin-error" class="alert" role="alert" tabindex="-1" bind:this={alertLine}>{w.errors[data.error]}</p>{/if}
      <div class="field">
        <label for="username">{w.username}</label>
        <input id="username" class="input" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required aria-describedby={data.error ? 'signin-error' : undefined} />
      </div>
      <div class="field">
        <label for="password">{w.password}</label>
        <div class="with-button">
          <input id="password" class="input" name="password" type={shown ? 'text' : 'password'} autocomplete="current-password" required aria-describedby={data.error ? 'signin-error' : undefined} />
          {#if ready}<button type="button" class="btn" onclick={() => (shown = !shown)}>{shown ? w.hide : w.show}</button>{/if}
        </div>
      </div>
      {#if data.returnTo}<input type="hidden" name="return_to" value={data.returnTo} />{/if}
      <button type="submit" class="btn btn-main">{w.button}</button>
    </form>
    <p class="read quiet">{w.forgot}</p>
    {/if}
  </div>
</AuthPage>
