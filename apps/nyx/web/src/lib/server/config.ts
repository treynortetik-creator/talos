// The web app's own address, from one setting only (NYX_PUBLIC_URL). It never comes from Host or X-Forwarded-*.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const isLoopback = (host: string): boolean => LOOPBACK.has(host) || host.endsWith('.localhost');

export interface PublicUrl {
  /** e.g. https://example.com : what an Origin header must equal for a write. */
  origin: string;
  /** __Host-nyx on https, nyx_dev on loopback http. */
  cookieName: '__Host-nyx' | 'nyx_dev';
}

/** An origin, https; http only for loopback. Anything else stops the server from starting. */
export function parsePublicUrl(value: string | undefined): PublicUrl {
  const fail = (): never => {
    throw new Error('NYX_PUBLIC_URL must be this web app\'s own origin: https://host (http only for localhost, 127.0.0.1 or [::1]), with no path, query, fragment or sign-in');
  };
  if (!value) return fail();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail();
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return fail();
  if (value !== url.origin && value !== `${url.origin}/`) return fail();
  if (url.protocol === 'https:') return { origin: url.origin, cookieName: '__Host-nyx' };
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return { origin: url.origin, cookieName: 'nyx_dev' };
  return fail();
}

/**
 * The address is baked into the build (Kit's `paths.origin`, which the node adapter then uses as the base of every request: never Host or X-Forwarded-*).
 * A server started with another NYX_PUBLIC_URL than the one it was built for would disagree with itself about who it is, so it does not start.
 * `built` is empty only when nothing was built (the dev server and the unit tests).
 */
export function assertBuiltFor(publicOrigin: string, built: string): void {
  if (built && built !== publicOrigin) throw new Error('This build is for another address than NYX_PUBLIC_URL: build again with NYX_PUBLIC_URL set to the address it is to serve');
}

/** A write is allowed only from this app's own pages: the browser's Origin header, exactly. */
export const isOwnOrigin = (origin: string | null, publicOrigin: string): boolean => origin === publicOrigin;

/** NYX_REVIEWS: unset (or anything but "off") means the Reviews screens are on. "off" turns them off: owners then decide through Claude. */
export const parseReviewsFlag = (value: string | undefined): boolean => (value ?? '').trim().toLowerCase() !== 'off';

/** NYX_HISTORY: only exactly "on" (spaces round it ignored) turns the History screens on. Unset, empty, "off", "ON", "yes": off. */
export const parseHistoryFlag = (value: string | undefined): boolean => (value ?? '').trim() === 'on';

/** NYX_GRAPH: unset (or anything but "off") means the Explore screens are on. "off" turns them off: no entry in the navigation, and both addresses are a 404. */
export const parseGraphFlag = (value: string | undefined): boolean => (value ?? '').trim().toLowerCase() !== 'off';
