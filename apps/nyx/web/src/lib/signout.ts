import { clearAllDrafts } from './draft.ts';

/**
 * Sign out: ask the core (through the edge), drop what this device kept when it says to, then leave by a full page load of /sign-in.
 * No screen uses it yet (the Settings screen is a later slice).
 */
export async function signOut(
  env: { fetch: typeof fetch; sessionStorage: Storage; localStorage: Storage; load: (href: string) => void } = {
    fetch: globalThis.fetch.bind(globalThis),
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    load: (href) => location.replace(href),
  },
): Promise<void> {
  try {
    const res = await env.fetch('/auth/sign-out', { method: 'POST', credentials: 'same-origin' });
    const body = res.ok ? ((await res.json().catch(() => null)) as { drop_local_data?: unknown } | null) : null;
    if (body?.drop_local_data === true) {
      try {
        env.sessionStorage.clear();
        env.localStorage.clear();
      } catch {
        // storage blocked: nothing was kept
      }
    }
  } catch {
    // the network is gone: the person still leaves; the core's session ends when it can be told
  }
  // Drafts of an edit are never left on a device that someone signed out of, whatever the core said (or whether it could be reached).
  clearAllDrafts(env.localStorage);
  env.load('/sign-in');
}
