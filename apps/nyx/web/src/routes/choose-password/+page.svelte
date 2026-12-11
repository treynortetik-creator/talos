<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { browser } from '$app/env';
  import { checkLink, checkPasswords, forget, takeLink, type Link, type PasswordProblem } from '#lib/choosepw.ts';
  import { W } from '#lib/words.ts';
  import AuthPage from '#lib/ui/AuthPage.svelte';

  let { data } = $props();
  const w = W.choosePassword;

  // FIRST, before anything else on this page runs: the link's fragment leaves the address bar and is kept for this tab (see lib/choosepw.ts).
  const taken: Link | null = browser ? takeLink(window) : null;
  let link: Link | null = $state(null);
  let ready = $state(false);
  let shown = $state(false);
  let problem: PasswordProblem | 'server' = $state(null);
  let password = $state('');
  let again = $state('');
  let busyCheck = $state(false); // the check said too many tries: said as it is, with the form
  let alertLine: HTMLElement | undefined = $state();
  let secretField: HTMLInputElement | undefined = $state();

  // A dead link is dead: the key is deleted and there is no form. No key and no fragment is the same.
  const dead = $derived(ready && (data.error === 'link_dead' || link === null));
  const line = $derived(dead ? w.errors.link_dead : problem && problem !== 'server' ? w.errors[problem] : busyCheck ? w.errors.too_many : data.error && data.error !== 'link_dead' ? w.errors[data.error] : null);

  onMount(async () => {
    if (data.error === 'link_dead') forget();
    link = data.error === 'link_dead' ? null : taken;
    // a link that is dead is said so at once, with no form; any other answer (or none) is the form, as before. No link is dead without asking.
    if (link) {
      const answer = await checkLink(link.s);
      if (answer === 'dead') {
        forget();
        link = null;
      } else busyCheck = answer === 'too_many';
    }
    ready = true;
    await tick();
    alertLine?.focus();
  });

  function submit(e: SubmitEvent) {
    problem = checkPasswords(password, again);
    if (problem || !link || !secretField) {
      e.preventDefault();
      void tick().then(() => alertLine?.focus());
      return;
    }
    secretField.value = link.s; // the secret is in the form only now, when it is sent, and goes nowhere else
  }
</script>

<AuthPage title={w.title}>
  <div class="stack">
    <noscript><p class="alert">{w.errors.link_dead}</p></noscript>
    {#if browser && !ready}<p class="read quiet" role="status">{w.checking}</p>{/if}
    {#if ready && !dead && link}
      <!-- The username is shown so a password manager can save the password with it; it has no name, so it is never posted. -->
      <form method="post" action="/auth/set-password" class="stack" onsubmit={submit}>
        {#if line}<p id="cp-error" class="alert" role="alert" tabindex="-1" bind:this={alertLine}>{line}</p>{/if}
        <div class="field">
          <label for="cp-username">{w.username}</label>
          <input id="cp-username" class="input" type="text" value={link.u} readonly autocomplete="username" autocapitalize="none" spellcheck="false" aria-describedby="cp-username-note" />
          <p id="cp-username-note" class="read quiet">{w.usernameHint}</p>
        </div>
        <div class="field">
          <label for="cp-password">{w.password}</label>
          <div class="with-button">
            <input id="cp-password" class="input" name="password" type={shown ? 'text' : 'password'} autocomplete="new-password" bind:value={password} aria-invalid={problem === 'too_short' || problem === 'too_long' || (!problem && (data.error === 'too_short' || data.error === 'too_long' || data.error === 'too_common')) ? 'true' : undefined} aria-describedby={line ? 'cp-error' : undefined} />
            <button type="button" class="btn" onclick={() => (shown = !shown)}>{shown ? W.signIn.hide : W.signIn.show}</button>
          </div>
        </div>
        <div class="field">
          <label for="cp-again">{w.again}</label>
          <input id="cp-again" class="input" type={shown ? 'text' : 'password'} autocomplete="new-password" bind:value={again} aria-invalid={problem === 'mismatch' ? 'true' : undefined} aria-describedby={line ? 'cp-error' : undefined} />
        </div>
        <input type="hidden" name="secret" bind:this={secretField} />
        <button type="submit" class="btn btn-main">{w.button}</button>
      </form>
    {:else if dead}
      <p id="cp-error" class="alert" role="alert" tabindex="-1" bind:this={alertLine}>{w.errors.link_dead}</p>
    {/if}
  </div>
</AuthPage>
