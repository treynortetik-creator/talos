import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// A one-use token for a form that is sent once (the new shared page). A plain form post cannot be guarded in the browser, so a second post of the same form
// (a double click with scripts off, Back to a form that was already sent) is known here and is not sent again. The token is signed (an HMAC over the person,
// the form and when it was made, with a secret only this server has), so a token that is made up, or that someone else was given, is refused.
// Which tokens were spent is kept in memory only: a restart, or a second web server, forgets them.
const spent = new Map<string, number>();
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX = 5_000;
const SHAPE = /^([0-9a-f]{16})\.([0-9a-f]{1,12})\.([0-9a-f]{32})$/;

const mac = (secret: string, who: string, form: string, nonce: string, time: string): string =>
  createHmac('sha256', secret).update(`nyx-form\0${who}\0${form}\0${nonce}\0${time}`).digest('hex').slice(0, 32);

/** A new token for this person's form (`form` is the kind of form: "new-team", "new-company"). */
export function issue(secret: string, who: string, form: string, now = Date.now()): string {
  const nonce = randomBytes(8).toString('hex');
  const time = now.toString(16);
  return `${nonce}.${time}.${mac(secret, who, form, nonce, time)}`;
}

/** What a token is, without using it: "ok" while it is good and not yet spent, "again" once it was spent, "refused" when it is not ours (see `spend`). */
export function peek(secret: string, who: string, form: string, token: unknown, now = Date.now()): 'ok' | 'again' | 'refused' {
  if (typeof token !== 'string') return 'refused';
  const m = SHAPE.exec(token);
  if (!m) return 'refused';
  const [, nonce, time, given] = m as unknown as [string, string, string, string];
  const want = mac(secret, who, form, nonce, time);
  if (given.length !== want.length || !timingSafeEqual(Buffer.from(given), Buffer.from(want))) return 'refused';
  const at = parseInt(time, 16);
  if (now - at > TTL_MS || at - now > 60_000) return 'refused';
  return spent.has(`${who}:${nonce}`) && now - (spent.get(`${who}:${nonce}`) as number) <= TTL_MS ? 'again' : 'ok';
}

/**
 * "ok" the first time a good token is used; "again" for one already spent; "refused" for no token, one that is not signed by this server for this person and
 * form, or one that has run out (six hours), so that nothing is sent on its word.
 */
export function spend(secret: string, who: string, form: string, token: unknown, now = Date.now()): 'ok' | 'again' | 'refused' {
  const seen = peek(secret, who, form, token, now);
  if (seen !== 'ok') return seen;
  for (const [k, t] of spent) {
    if (now - t <= TTL_MS) break; // (oldest first)
    spent.delete(k);
  }
  const key = `${who}:${(token as string).split('.')[0]}`;
  if (spent.has(key)) return 'again';
  spent.set(key, now);
  if (spent.size > MAX) spent.delete(spent.keys().next().value as string);
  return 'ok';
}

/** For tests. */
export const forgetTokens = (): void => spent.clear();
