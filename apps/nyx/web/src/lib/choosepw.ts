// The choose-password page's own logic: the link's fragment, where the secret is kept in the browser, and the checks made before posting.
// The secret is carried by one thing only: the form post. Never a URL, log, error, console, the title, or another request.
const KEY = 'nyx-choose-password';
const SECRET = /^[A-Za-z0-9_-]{16,200}$/;

export interface Link {
  s: string;
  u: string;
}

/** `#s=<secret>&u=<username>`. Both must be well formed, or there is no link. */
export function parseFragment(hash: string): Link | null {
  if (!hash.startsWith('#')) return null;
  const p = new URLSearchParams(hash.slice(1));
  const s = p.get('s');
  const u = p.get('u');
  return s !== null && u !== null && SECRET.test(s) && u.length >= 1 && u.length <= 64 && !/[\u0000-\u001f\u007f]/.test(u) ? { s, u } : null;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const store = (): Store | null => {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
};

/** What was kept in this tab, read once more. */
export function readKept(s: Store | null = store()): Link | null {
  try {
    const raw = s?.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Link>;
    return typeof v.s === 'string' && typeof v.u === 'string' && SECRET.test(v.s) && v.u.length >= 1 && v.u.length <= 64 ? { s: v.s, u: v.u } : null;
  } catch {
    return null;
  }
}
export function keep(link: Link, s: Store | null = store()): void {
  try {
    s?.setItem(KEY, JSON.stringify(link));
  } catch {
    // storage blocked: the secret stays in memory for this load
  }
}
export function forget(s: Store | null = store()): void {
  try {
    s?.removeItem(KEY);
  } catch {
    // nothing kept
  }
}

/**
 * Called first, in the page's own script: takes the link out of the address bar (so it is not in the history, a screenshot of the address or a later request)
 * and keeps it. With no fragment, what an earlier load kept is read instead (a reload, or an error return).
 */
export function takeLink(w: { location: Pick<Location, 'hash' | 'pathname' | 'search'>; history: Pick<History, 'replaceState' | 'state'> }, s: Store | null = store()): Link | null {
  const link = parseFragment(w.location.hash);
  if (w.location.hash) w.history.replaceState(w.history.state, '', w.location.pathname + w.location.search);
  if (link) {
    keep(link, s);
    return link;
  }
  return readKept(s);
}

/**
 * Asks the core, from the browser, whether the link is still good (POST /auth/check-link: form-encoded, the secret in the body only, never a URL).
 * Dead is dead; too many tries is said as it is and the link may be alive; any other answer, or none, is `unknown` and the form is shown as it always was.
 */
export async function checkLink(secret: string, send: typeof fetch = fetch): Promise<'alive' | 'dead' | 'too_many' | 'unknown'> {
  try {
    const res = await send('/auth/check-link', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret }),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 429) return 'too_many';
    if (res.status !== 200) return 'unknown';
    const v = (await res.json()) as { link?: unknown };
    return v.link === 'alive' ? 'alive' : v.link === 'dead' ? 'dead' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const POINTS = (password: string): number => [...password.normalize('NFC')].length;
export type PasswordProblem = 'too_short' | 'too_long' | 'mismatch' | null;
/** Counted in code points after NFC, as the core counts. The password that is posted is exactly what was typed. */
export function checkPasswords(password: string, again: string): PasswordProblem {
  const n = POINTS(password);
  if (n < 12) return 'too_short';
  if (n > 256) return 'too_long';
  return password.normalize('NFC') === again.normalize('NFC') ? null : 'mismatch';
}
