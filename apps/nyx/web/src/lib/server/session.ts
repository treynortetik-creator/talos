import type { Session } from './types.ts';

const VALUE = /^[A-Za-z0-9._~%=+/-]{1,512}$/;

/**
 * The session is the one cookie of this name in the request, and nothing else about the cookies is read or kept.
 * Two cookies of the name (a stray one on a parent domain, say), an empty or odd value, or none: no session.
 */
export function readSession(cookieHeader: string | null, name: string): Session | null {
  if (!cookieHeader) return null;
  let found: string | null = null;
  let n = 0;
  for (const part of cookieHeader.split(';')) {
    const p = part.trim();
    const eq = p.indexOf('=');
    if (eq === -1 || p.slice(0, eq) !== name) continue;
    if (++n > 1) return null;
    found = p.slice(eq + 1);
  }
  return found !== null && VALUE.test(found) ? { cookie: found } : null;
}
