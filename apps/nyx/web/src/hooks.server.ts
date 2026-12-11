import { building } from '$app/env';
import type { Handle } from '@sveltejs/kit/hooks';
import { NYX_PUBLIC_URL } from '$app/env/private';
import { assertBuiltFor, isOwnOrigin, parsePublicUrl } from '#lib/server/config.ts';
import { readSession } from '#lib/server/session.ts';

// The web app's address is baked into the build from NYX_PUBLIC_URL (vite.config.ts: Kit's paths.origin, which the node adapter uses as the base of every
// request URL, so it never comes from Host or X-Forwarded-*). The server does not start on anything else, or on a NYX_PUBLIC_URL other than the one built.
// (Not while building: the settings are those of the place it runs, not of the build.)
const PUBLIC = building ? null : parsePublicUrl(NYX_PUBLIC_URL);
if (PUBLIC) assertBuiltFor(PUBLIC.origin, __NYX_BUILT_ORIGIN__);

const plain = (status: number, body: string): Response => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': "default-src 'none'" } });

export const handle: Handle = async ({ event, resolve }) => {
  const { origin, cookieName } = PUBLIC ?? { origin: '', cookieName: 'nyx_dev' };
  const method = event.request.method;
  // The Origin check is the only defence against a page of another site posting as the person: every write must say it comes from this app's own address
  // (a missing one, "null", another port or scheme: all refused), before any route runs.
  // Every route can now be sent 210 MB (BODY_SIZE_LIMIT, for the import upload), so the web app keeps what the edge keeps: 1 MB, except exactly POST /import/upload.
  // A body of unknown length (chunked) is refused as well; a request with no body at all has neither header and goes on.
  const length = event.request.headers.get('content-length');
  const tooBig = method !== 'GET' && method !== 'HEAD' && event.url.pathname !== '/import/upload' &&
    ((length !== null && !(/^\d{1,15}$/.test(length) && Number(length) <= 1024 * 1024)) || (length === null && event.request.headers.has('transfer-encoding')));
  const refused = method !== 'GET' && method !== 'HEAD' && !isOwnOrigin(event.request.headers.get('origin'), origin);
  event.locals.session = readSession(event.request.headers.get('cookie'), cookieName);
  // An address with a file extension that is not a real file (the adapter serves real ones before this runs): a plain 404, and the core is not asked.
  // (A data answer's own address ends in .json, but event.url is already the page's.)
  const notAFile = !event.isDataRequest && /\.[^/]*$/.test(event.url.pathname);
  const res = refused ? plain(403, 'Forbidden') : tooBig ? plain(413, 'Payload Too Large') : notAFile ? plain(404, 'Not Found') : await resolve(event);
  const h = res.headers;
  // NOT no-referrer. With no-referrer, Chromium and WebKit send "Origin: null" on a form post, and the core refuses that (403): no sign-in would ever work.
  h.set('referrer-policy', 'same-origin');
  h.set('x-content-type-options', 'nosniff');
  h.set('x-frame-options', 'DENY');
  // Every page and every data answer is one person's: no shared or disk cache.
  if (!h.get('cache-control')?.includes('immutable')) h.set('cache-control', 'private, no-store');
  return res;
};
