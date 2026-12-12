import type http from 'node:http';
import { withUser } from './db.ts';
import { type Deps, clientIp, redirect, sendText, sha256 } from './deps.ts';
import { clearCookie, parseCookies, readBody, safeReturnTo, sendJson, sessionCookie } from './http.ts';
import { dummyHash, hashPassword, normalise, codePoints, MAX_CODE_POINTS, passwordProblem, verifyPassword } from './passwords.ts';
import { SlowDown } from './limits.ts';
import { signIn } from './session.ts';

const FORM_LIMIT = 4096;

/** Reads a small urlencoded form. Anything else is a plain refusal here (these are form posts, not JSON). */
async function readForm(d: Deps, req: http.IncomingMessage, res: http.ServerResponse): Promise<URLSearchParams | null> {
  if (req.method !== 'POST') { sendText(res, 405, 'Method not allowed', { allow: 'POST' }); return null; }
  // The order: method (405), Origin (403), body size (413), content type (415); the caller's rate limit (429) comes after. The Origin is checked
  // before the body is read: a missing, null or foreign Origin changes nothing and reads nothing.
  if (req.headers.origin !== d.origin) { sendText(res, 403, 'Forbidden'); return null; }
  try {
    const ct = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const raw = await readBody(req, FORM_LIMIT);
    if (ct !== 'application/x-www-form-urlencoded') { sendText(res, 415, 'Unsupported media type'); return null; }
    return new URLSearchParams(raw.toString('utf8'));
  } catch { sendText(res, 413, 'Too large'); return null; }
}

const withReturn = (path: string, e: string, returnTo: string) => `${path}?e=${e}${returnTo !== '/' ? `&return_to=${encodeURIComponent(returnTo)}` : ''}`;

export interface Accounts {
  limiter: SlowDown;
  passwordPost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  setPasswordPost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  checkLinkPost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
}

/** A choose-password link's secret: what the admin command prints (32 random bytes, base64url). Anything else is dead before any lookup. */
const LINK_SECRET = /^[A-Za-z0-9_-]{43}$/;
/** The slow-down key for one link: set-password and check-link use this same key in the same limiter, so they share one budget. */
const linkKey = (secret: string) => 'link:' + sha256(secret.slice(0, 200)).toString('hex');

export function createAccounts(d: Deps): Accounts {
  const limiter = new SlowDown(d.clock);
  /** Work after limiter.enter() that can throw (the database, the hash): a server error is not a wrong guess, so the try is given back. */
  const guarded = async <T>(key: string, addr: string | null, work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (e) { limiter.undo(key, addr); throw e; }
  };
  void dummyHash(); // paid for now, not on the first unknown-name sign-in
  const start = async (req: http.IncomingMessage, userId: string): Promise<string[] | null> => {
    const sid = await signIn(d.pool, userId, parseCookies(req.headers.cookie).get(d.session.name));
    return sid ? [sessionCookie(d.session, sid)] : null;
  };

  async function passwordPost(req: http.IncomingMessage, res: http.ServerResponse) {
    const f = await readForm(d, req, res); if (!f) return;
    const returnTo = safeReturnTo(f.get('return_to'));
    const to = (e: string) => redirect(res, 303, withReturn('/sign-in', e, returnTo));
    const addr = clientIp(d, req);
    const username = normalise(f.get('username') ?? '').toLowerCase().slice(0, 100);
    const password = normalise(f.get('password') ?? '');
    // Over 256 code points: refused before any hash runs, the same for every name.
    if (codePoints(password) > MAX_CODE_POINTS) return to('too_long');
    if (!limiter.enter(username, addr)) return to('too_many'); // the password is not looked at while a window is active
    const { row, good } = await guarded(username, addr, async () => {
      const row = await withUser(d.pool, null, async (c) => (await c.query('select * from nyx.credential_for($1)', [username])).rows[0] as { user_id: string; password_hash: string } | undefined);
      // An unknown name (or no password, or a disabled person) verifies against a dummy hash: same work, same answer.
      return { row, good: await verifyPassword(password, row?.password_hash ?? await dummyHash()) };
    });
    if (!row || !good) return to('no_match'); // already counted by enter
    limiter.ok(username, addr);
    const cookie = await start(req, row.user_id);
    if (!cookie) return to('no_match');
    return redirect(res, 303, returnTo, { 'set-cookie': cookie });
  }

  async function setPasswordPost(req: http.IncomingMessage, res: http.ServerResponse) {
    const f = await readForm(d, req, res); if (!f) return;
    const to = (e: string) => redirect(res, 303, `/choose-password?e=${e}`);
    const secret = f.get('secret') ?? '';
    const password = normalise(f.get('password') ?? '');
    const key = linkKey(secret), addr = clientIp(d, req);
    if (!limiter.enter(key, addr)) return to('too_many');
    const problem = passwordProblem(password);
    if (problem) { limiter.undo(key, addr); return to(problem); } // a form problem is not a wrong guess
    if (!LINK_SECRET.test(secret)) return to('link_dead');
    const userId = await guarded(key, addr, async () => {
      const hash = await hashPassword(password);
      return withUser(d.pool, null, async (c) => (await c.query('select nyx.password_set_via_link($1,$2) as u', [sha256(secret), hash])).rows[0].u as string | null);
    });
    if (!userId) return to('link_dead');
    limiter.undo(key, addr); // the link was right
    const cookie = await start(req, userId);
    if (!cookie) return to('link_dead');
    return redirect(res, 303, '/', { 'set-cookie': cookie });
  }

  /**
   * POST /auth/check-link {secret}: is this choose-password link still usable? Asked by the choose-password page before it shows the form, so a
   * dead link is said at once. It uses and changes nothing (no use, no session, nothing stored about the link) and answers only alive or dead,
   * never why. Its guards are set-password's own: the same form reader (Origin first, 4 KB, urlencoded only), the same limiter under the same key,
   * so a check and a set-password together get exactly set-password's budget (every check counts in the global window; a dead one counts as a
   * failure for that link, as a dead set-password does). One secret per request, looked up the same way: by its sha256, in one query.
   */
  async function checkLinkPost(req: http.IncomingMessage, res: http.ServerResponse) {
    const f = await readForm(d, req, res); if (!f) return;
    const answer = (link: 'alive' | 'dead') => sendJson(res, 200, { link }, { 'cache-control': 'no-store' });
    const secret = f.get('secret') ?? '';
    const key = linkKey(secret), addr = clientIp(d, req);
    if (!limiter.enter(key, addr)) return sendJson(res, 429, { error: { code: 'too_many', message: 'Too many tries. Wait a moment.' } }, { 'cache-control': 'no-store' });
    if (!LINK_SECRET.test(secret)) return answer('dead');
    const alive = await guarded(key, addr, () => withUser(d.pool, null, async (c) => (await c.query('select nyx.password_link_alive($1) as a', [sha256(secret)])).rows[0].a === true));
    if (!alive) return answer('dead');
    limiter.undo(key, addr); // a live link is not a failure
    return answer('alive');
  }
  return { limiter, passwordPost, setPasswordPost, checkLinkPost };
}
export { clearCookie };
