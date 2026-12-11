// What every form of these screens does before it sends: finds who is asking (a read, so nothing was sent when it fails) and spends the form's one-use token
// (a form is sent once: see formtoken.ts). Then the answer of the core becomes the screen that says what happened, with the person's words kept.
import { CoreError } from './core.ts';
import { DRAFT_SECRET } from './draft-secret.ts';
import { deviceKey } from './devicekey.ts';
import { issue, peek, spend } from './formtoken.ts';
import { checked, coreFor } from './load.ts';
import { PATHS } from './paths.ts';
import type { Outcome } from './proposalact.ts';
import { parseMe } from './validate.ts';

export type Screen = 'signedout' | 'failed' | 'refused' | 'unsure' | 'gone' | 'invalid' | 'none';
export interface Flow {
  core: ReturnType<typeof coreFor>;
  who: string;
  /** The person's own zone (UTC while it is not set), for the days an answer names. */
  zone: string;
  /** A new token for this form, for every answer that stays on it. */
  fresh: () => string;
  /** What the posted token is, without using it: for a screen that looks at the page before it sends (the token is spent only once it will send). */
  peek: () => 'ok' | 'again' | 'refused';
  /** Spends the posted token: "ok" the first time, "again" when it was used before, "refused" when it is not ours. */
  spend: () => 'ok' | 'again' | 'refused';
}

/**
 * Why `prepare` said "failed" for a request: the core could not be reached at all (`connect`: nothing could have been sent), or it answered with an error (`problem`).
 * For the screens that tell the two apart (History); every other screen says "failed" for both.
 */
export const failureOf = new WeakMap<object, 'connect' | 'problem'>();

/** The person who is asking, and a way to spend the form's token. A string says why not: signed out (no session, or the core says so), or the core cannot be read. */
export async function prepare(locals: App.Locals, form: string, posted: string | null): Promise<Flow | 'signedout' | 'failed'> {
  if (!locals.session) return 'signedout';
  const core = coreFor(locals.session);
  let who: string;
  let zone: string;
  try {
    const raw = await core.get(PATHS.me);
    const me = checked(() => parseMe(raw));
    who = deviceKey(DRAFT_SECRET, me.person.id);
    zone = me.zone;
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    if (e.kind === 'signed_out') return 'signedout';
    failureOf.set(locals, e.kind === 'unreachable' && !e.sent ? 'connect' : 'problem');
    return 'failed';
  }
  return { core, who, zone, fresh: () => issue(DRAFT_SECRET, who, form), peek: () => peek(DRAFT_SECRET, who, form, posted), spend: () => spend(DRAFT_SECRET, who, form, posted) };
}

/** A token for the form, for the load that draws it. */
export const tokenFor = (who: string, form: string): string => issue(DRAFT_SECRET, who, form);

/** The screen and status of an outcome that is a refusal of one kind or another; null for the ones each form answers itself (done, moved, decided, invalid). */
export function plain(o: Outcome): { status: number; screen: Screen } | null {
  switch (o.kind) {
    case 'refused':
      return { status: 403, screen: 'refused' };
    case 'gone':
      return { status: 404, screen: 'gone' };
    case 'unsure':
      return { status: 503, screen: 'unsure' };
    case 'unreachable':
      return { status: 503, screen: 'failed' };
    default:
      return null;
  }
}
