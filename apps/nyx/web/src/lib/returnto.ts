// The web side of a rule the core also checks: where a person may be sent after signing in.
// The web app NEVER navigates to a return_to. It only copies a checked one into the sign-in form's hidden field and the Google link's query.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const WORD = '[a-z0-9-]{1,40}';
const PATHS: RegExp[] = [
  '/', '/team', '/company', '/search', '/explore', '/explore/graph', '/reviews', '/settings', '/setup', `/setup/${WORD}`,
  `/page/${UUID}`, `/page/${UUID}/${WORD}`, `/reviews/${UUID}`, `/suggestion/${UUID}`, '/team/new', '/company/new', '/import', `/import/${UUID}`,
].map((p) => new RegExp(`^${p}$`));
const CONSENT = /^req=[A-Za-z0-9_-]{20,64}$/;
const MAX = 400;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The value when it is allowed, else null. The value is returned as it came in (still encoded), as the core will see it. */
export function validReturnTo(v: unknown, reviewsOn = true, historyOn = false): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX) return null;
  if (v.includes('//') || v.includes('\\') || CONTROL.test(v) || /%2f|%5c|%2e/i.test(v)) return null;
  const q = v.indexOf('?');
  const rawPath = q === -1 ? v : v.slice(0, q);
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (path.includes('//') || path.includes('\\') || CONTROL.test(path)) return null;
  // with Reviews off (NYX_REVIEWS) there is no such screen to come back to: the person lands on Mine
  if (!reviewsOn && /^\/reviews(\/|$)/.test(path)) return null;
  // History is its own switch (NYX_HISTORY, off unless on): with it off /page/<uuid>/history is no screen, so no return_to is kept for it
  if (!historyOn && /^\/page\/[^/]+\/history$/.test(path)) return null;
  if (q === -1) return PATHS.some((p) => p.test(path)) ? v : null;
  return path === '/oauth/consent' && CONSENT.test(v.slice(q + 1)) ? v : null;
}

/** For a person who has been found signed out at this address: /sign-in, with the address as return_to only when the allowlist has it (its query dropped when that is what spoils it). */
export function signInHref(pathname: string, search = '', reviewsOn = true, historyOn = false): string {
  const to = validReturnTo(pathname + search, reviewsOn, historyOn) ?? validReturnTo(pathname, reviewsOn, historyOn);
  return to === null ? '/sign-in' : `/sign-in?return_to=${encodeURIComponent(to)}`;
}
