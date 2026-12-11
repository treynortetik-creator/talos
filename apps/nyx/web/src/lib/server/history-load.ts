// /page/:id/history: every version of a page, newest first, one chosen against the page now, and "Bring this version back" (UI-SPEC section 5, "History.").
// Off unless NYX_HISTORY is "on": then the screen is not there (404 inside the shell). A page of mine, and a shared page for its owner or a curator, bring a version back
// through the core's own route; everyone else is sent to Suggest, which starts with that version's words.
// Every send names the version the person was shown, spends the form's one-use token (a form is sent once), and never says "brought back" unless the core did.
import { error, fail, redirect } from '@sveltejs/kit';
import { dayOf, formatTime } from '../dates.ts';
import { FLASH_NAME, flashBrought, readFlash } from '../flash.ts';
import { PAGE, readCursor, readFrom, readN } from '../history.ts';
import { isPageId } from '../links.ts';
import { readVersion } from '../suggest.ts';
import { CoreError } from './core.ts';
import { HISTORY_ON } from './flags.ts';
import { failureOf, plain, prepare, tokenFor, type Screen } from './formflow.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { getPage } from './page-load.ts';
import { PATHS } from './paths.ts';
import { act } from './proposalact.ts';
import type { VersionList, VersionView } from './types-history.ts';
import type { Page } from './types.ts';
import { parseVersionList, parseVersionView } from './validate-history.ts';
import { parsePage, parseSaved } from './validate.ts';

type Cookies = { get: (n: string) => string | undefined; set: (n: string, v: string, o: Record<string, unknown>) => void; delete: (n: string, o: { path: string }) => void };
type LoadEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; parent: () => Promise<{ formKey: string; shell: { zone: string } }>; cookies: Cookies };
type SendEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; request: Request; cookies: Cookies };

/** What the person may do about an old version, from what the page says they may (the server decides again on every write). */
export type Mode = 'mine' | 'owner' | 'curator' | 'member' | 'reader';
export const modeOf = (p: Page): Mode => (p.place === 'mine' ? (p.can.edit ? 'mine' : 'reader') : p.can.decide ? (p.owner?.me ? 'owner' : 'curator') : p.can.propose ? 'member' : 'reader');
/** Who brings a version back themselves. */
const brings = (m: Mode): boolean => m === 'mine' || m === 'owner' || m === 'curator';

export async function loadHistory(event: LoadEvent) {
  const { params, url, locals } = event;
  // Off: there is no such screen. A page that does not exist and one you may not see answer in the same words.
  if (!HISTORY_ON || !isPageId(params.id)) error(404, { message: 'failed' });
  const session = requireSession(event);
  const { formKey: who } = await event.parent();
  const r = await getPage(locals, params.id);
  if (!r.ok) failWith(r.error, event);
  const page = r.page;
  const core = coreFor(session);
  const cursor = readCursor(url.searchParams.get('cursor'));
  let list: VersionList;
  let at = cursor;
  try {
    let raw: unknown;
    try {
      raw = await core.get(PATHS.versions(params.id, PAGE, cursor));
    } catch (e) {
      // a cursor the core does not know (a bad one is 400): the newest versions, not an error page
      if (!(e instanceof CoreError) || e.kind !== 'bad_request' || cursor === null) throw e;
      at = null;
      raw = await core.get(PATHS.versions(params.id, PAGE, null));
    }
    list = checked(() => parseVersionList(raw, { first: at === null }));
  } catch (e) {
    failWith(e, event);
  }
  // the version being looked at (never the page now: that is what it is looked at against)
  const asked = readN(url.searchParams.get('v'));
  let view: VersionView | null = null;
  if (asked !== null && asked < list.currentVersion) {
    try {
      const raw = await core.get(PATHS.version(params.id, asked));
      view = checked(() => parseVersionView(raw));
      if (view.version.version !== asked) throw new CoreError('failed');
    } catch (e) {
      // a version that is not there is no choice made; anything else that goes wrong is the screen's
      if (!(e instanceof CoreError && e.kind === 'not_found')) failWith(e, event);
    }
  }
  const mode = modeOf(page);
  // "The version from [date] is back" is said once, and only to the page it was said for (the cookie is taken back)
  const flash = readFlash(event.cookies.get(FLASH_NAME));
  if (flash?.kind === 'brought') event.cookies.delete(FLASH_NAME, { path: '/' });
  const done = flash?.kind === 'brought' && flash.id === params.id ? { n: flash.n, day: flash.day } : null;
  return {
    page: { id: page.id, title: page.title, place: page.place, placeName: page.placeName, version: page.version },
    list,
    cursor: at,
    from: at === null ? 0 : readFrom(url.searchParams.get('from')),
    view,
    mode,
    confirm: view !== null && brings(mode) && url.searchParams.get('confirm') === '1',
    done,
    now: new Date().toISOString(),
    token: tokenFor(who, `bring-${params.id}`),
  };
}

/** What stays on the screen after a send that did not end in "back": the screen that says what happened, which version, the version it was made against, and a new token. */
const stay = (status: number, screen: Screen | 'moved' | 'invalid' | 'same' | 'problem', token: string | null, n: number | null, base: number | null, more: { who?: string | null; at?: string | null } = {}) =>
  fail(status, { screen, token, n, base, who: more.who ?? null, at: more.at ?? null });

async function bring(event: SendEvent) {
  const { params, request, cookies } = event;
  if (!HISTORY_ON || !isPageId(params.id)) error(404, { message: 'failed' });
  const fd = await request.formData();
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  const n = readVersion(fd, 'n');
  const base = readVersion(fd, 'base_version');
  const flow = await prepare(event.locals, `bring-${params.id}`, posted);
  if (flow === 'signedout') return stay(401, 'signedout', posted, n, base);
  if (flow === 'failed') return failureOf.get(event.locals) === 'connect' ? stay(503, 'failed', posted, n, base) : stay(503, 'problem', posted, n, base);
  if (n === null || base === null) error(400, { message: 'failed' });
  const st = (status: number, screen: Screen | 'moved' | 'invalid' | 'same' | 'problem', token: string | null, more: { who?: string | null; at?: string | null } = {}) => stay(status, screen, token, n, base, more);
  const zone = flow.zone;
  const who = (p: Page | null): string | null => (p?.updatedBy ? (p.updatedBy.me ? 'You' : p.updatedBy.name) : null);
  // the page (what the person may do with it, and the version it is) and the version (its day): reads, so nothing is sent when one fails
  let page: Page;
  let view: VersionView;
  try {
    const rawPage = await flow.core.get(PATHS.page(params.id));
    page = checked(() => parsePage(rawPage));
    const rawVersion = await flow.core.get(PATHS.version(params.id, n));
    view = checked(() => parseVersionView(rawVersion));
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    if (e.kind === 'signed_out') return st(401, 'signedout', posted);
    if (e.kind === 'not_found' || e.kind === 'not_allowed') error(404, { message: 'failed' });
    return e.kind === 'unreachable' && !e.sent ? st(503, 'failed', flow.fresh()) : st(503, 'problem', flow.fresh());
  }
  if (!brings(modeOf(page))) return st(403, 'refused', flow.fresh());
  // a token that is not ours, or was used already (this send was made once), is answered before anything else: the page having moved since is no news of this send
  const seen = flow.peek();
  if (seen === 'refused') return st(403, 'refused', flow.fresh());
  if (seen === 'again') return st(503, 'unsure', flow.fresh());
  // the page moved since the person was shown it: nothing is sent, and the token is not spent (the page as it is now is what is shown next)
  if (page.version !== base) return st(409, 'moved', flow.fresh(), { who: who(page), at: formatTime(page.updatedAt, zone) });
  const day = dayOf(view.version.at, zone);
  const used = flow.spend();
  if (used === 'refused') return st(403, 'refused', flow.fresh());
  if (used === 'again') return st(503, 'unsure', flow.fresh());
  let out;
  try {
    out = await act(flow.core, 'POST', PATHS.bringBack(params.id, n), { base_version: base }, request.headers.get('origin'));
  } catch (e) {
    if (e instanceof CoreError) return st(401, 'signedout', flow.fresh());
    throw e;
  }
  // done: said only when the answer is the page, with its version (an answer that cannot be read may still have been done, and is never done again: "may have been brought back")
  if (out.kind === 'ok') {
    let saved: Page | null = null;
    try {
      saved = checked(() => parseSaved(out.value).page);
    } catch {
      saved = null;
    }
    if (saved === null || !Number.isInteger(saved.version)) return st(503, 'unsure', flow.fresh());
    cookies.set(FLASH_NAME, flashBrought(params.id, n, day), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 120 });
    redirect(303, `/page/${params.id}/history`);
  }
  if (out.kind === 'moved') {
    // the core's 409 may not carry the page: it is read again, so the note always has the person and the time
    let now: Page | null = out.page;
    if (!now) {
      try {
        const raw = await flow.core.get(PATHS.page(params.id));
        now = checked(() => parsePage(raw));
      } catch {
        now = null;
      }
    }
    return st(409, 'moved', flow.fresh(), { who: who(now), at: now ? formatTime(now.updatedAt, zone) : null });
  }
  // 422 version/not_allowed: version n says what the page says now (nothing to bring back); any other 422 (version/bad_format: n is the current version, a body) is a refusal
  if (out.kind === 'invalid') return st(422, out.raw?.some((f) => f.field === 'version' && f.code === 'not_allowed') ? 'same' : 'invalid', flow.fresh());
  if (out.kind === 'gone') error(404, { message: 'failed' });
  const p = plain(out);
  // (a 409 that is about a proposal and not the page says nothing was made)
  return p ? st(p.status, p.screen, flow.fresh()) : st(403, 'refused', flow.fresh());
}

/** Enter in the page presses the form's first button: a hidden one that sends nothing. */
async function stayPut(event: SendEvent) {
  if (!HISTORY_ON) error(404, { message: 'failed' });
  requireSession(event);
  const fd = await event.request.formData();
  const token = fd.get('token');
  return { screen: 'none' as Screen, token: typeof token === 'string' ? token : null, n: readVersion(fd, 'n'), base: readVersion(fd, 'base_version'), who: null as string | null, at: null as string | null };
}

export const historyActions = { bring: (e: SendEvent) => bring(e), stay: (e: SendEvent) => stayPut(e) };
