import { error, redirect } from '@sveltejs/kit';
import { NYX_CORE_URL, NYX_PUBLIC_URL } from '$app/env/private';
import { signInHref } from '../returnto.ts';
import { HISTORY_ON, REVIEWS_ON } from './flags.ts';
import { CoreError, createCore, statusFor } from './core.ts';
import { parsePublicUrl } from './config.ts';
import { nodePost } from './import-post.ts';
import { ShapeError } from './validate.ts';
import type { Session } from './types.ts';

/** The one door to the core. Only the server uses it; the session cookie never leaves it. It sends that cookie alone (the browser's others are not passed on). */
export const coreFor = (session: Session) =>
  createCore({ baseUrl: NYX_CORE_URL, cookie: `${parsePublicUrl(NYX_PUBLIC_URL).cookieName}=${session.cookie}`, fetch: globalThis.fetch });

/** Where the core is and the session's own cookie, for the one call that streams (the import upload): a call that is not made through `coreFor` carries nothing else. */
export const coreTarget = (session: Session) => ({ baseUrl: NYX_CORE_URL, cookie: `${parsePublicUrl(NYX_PUBLIC_URL).cookieName}=${session.cookie}`, post: nodePost });

export type Where = Pick<import('@sveltejs/kit').RequestEvent, 'url' | 'isDataRequest'>;

/**
 * The person is signed out (no cookie, or the core says so). A page request is sent to /sign-in with where they were (when that address is allowed).
 * A data request (a move inside the app) is answered 401 instead: the browser then leaves by a full page load, so nothing of the person stays on screen.
 */
export function signedOut(e: Where): never {
  if (e.isDataRequest) error(401, { message: 'signed out' });
  redirect(303, signInHref(e.url.pathname, e.url.search, REVIEWS_ON, HISTORY_ON));
}

/** No session: end here, before any load can reach the core. */
export function requireSession(e: Where & { locals: App.Locals }): Session {
  if (!e.locals.session) signedOut(e);
  return e.locals.session!;
}

/** A wrong shape from the core is `failed`; only the name of the field is logged, never its value. */
export function checked<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof ShapeError) {
      console.error(e.message);
      throw new CoreError('failed');
    }
    throw e;
  }
}

/** Signed out (401), or a disabled person (the core's 403 on /api/me, shell: true), is the same thing. */
export const isSignedOut = (e: unknown, opts: { shell?: boolean } = {}): boolean =>
  e instanceof CoreError && (e.kind === 'signed_out' || (opts.shell === true && e.kind === 'not_allowed'));

export function failWith(e: unknown, where?: Where & { shell?: boolean }): never {
  if (where && isSignedOut(e, { shell: where.shell })) signedOut(where);
  const status = statusFor(e);
  error(status, { message: status === 401 ? 'signed out' : 'failed' });
}
