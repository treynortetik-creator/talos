// /reviews: the changes people suggested that the person decides (For you), their own (Yours) and the ones decided (Decided), and the pages to check again
// (docs/API.md 11.3, and `expired_pages` of 7.2 with "Still right", 8.2.2). Turned off with NYX_REVIEWS: then none of it is there.
import { error, fail, redirect } from '@sveltejs/kit';
import { FLASH_NAME, flashChecked, readFlash } from '../flash.ts';
import { isPageId } from '../links.ts';
import { VIEW, isTab, type Tab } from '../reviewsview.ts';
import { readVersion } from '../suggest.ts';
import { REVIEWS_ON } from './flags.ts';
import { CoreError } from './core.ts';
import { plain, prepare, tokenFor } from './formflow.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { PATHS } from './paths.ts';
import { act } from './proposalact.ts';
import type { ExpiredPage, ProposalList } from './types-reviews.ts';
import { parseExpired, parseProposalList } from './validate-reviews.ts';

type LoadEvent = Parameters<typeof requireSession>[0] & { parent: () => Promise<{ formKey: string }>; cookies: { get: (n: string) => string | undefined; delete: (n: string, o: { path: string }) => void } };

export async function loadReviews(event: LoadEvent) {
  if (!REVIEWS_ON) error(404, { message: 'failed' });
  const session = requireSession(event);
  const { formKey: who } = await event.parent();
  const raw = event.url.searchParams.get('show');
  const tab: Tab = isTab(raw) ? raw : 'foryou';
  const core = coreFor(session);
  let list: ProposalList;
  try {
    const answer = await core.get(PATHS.proposalList(VIEW[tab], 50));
    list = checked(() => parseProposalList(answer));
  } catch (e) {
    failWith(e, event);
  }
  // The pages to check again come from Mine's own read. They are not what this screen is for: when that read fails the changes still show.
  let pages: ExpiredPage[] = [];
  if (tab === 'foryou') {
    try {
      const start = await core.get(PATHS.start);
      pages = checked(() => parseExpired(start));
    } catch (e) {
      if (e instanceof CoreError && e.kind === 'signed_out') failWith(e, event);
      pages = [];
    }
  }
  // "Marked as still right" is said once (the cookie is taken back)
  const done = readFlash(event.cookies.get(FLASH_NAME))?.kind === 'checked';
  if (done) event.cookies.delete(FLASH_NAME, { path: '/' });
  return {
    tab,
    list,
    pages: pages.map((p) => ({ ...p, token: tokenFor(who, `checked-${p.id}`) })),
    done,
    now: new Date().toISOString(),
  };
}

type SendEvent = Parameters<typeof requireSession>[0] & { request: Request; cookies: { set: (n: string, v: string, o: Record<string, unknown>) => void } };

/** "Still right": POST /api/pages/:id/checked with the version the person saw. */
export async function stillRight(event: SendEvent) {
  if (!REVIEWS_ON) error(404, { message: 'failed' });
  const fd = await event.request.formData();
  const id = fd.get('page_id');
  const version = readVersion(fd, 'version');
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  if (typeof id !== 'string' || !isPageId(id) || version === null) error(400, { message: 'failed' });
  const st = (status: number, screen: string, token: string | null) => fail(status, { screen, id, token });
  const flow = await prepare(event.locals, `checked-${id}`, posted);
  if (flow === 'signedout') return st(401, 'signedout', posted);
  if (flow === 'failed') return st(503, 'failed', posted);
  const used = flow.spend();
  if (used === 'refused') return st(403, 'refused', flow.fresh());
  if (used === 'again') return st(503, 'unsure', flow.fresh());
  let out;
  try {
    out = await act(flow.core, 'POST', PATHS.pageChecked(id), { base_version: version }, event.request.headers.get('origin'));
  } catch (e) {
    if (e instanceof CoreError) return st(401, 'signedout', flow.fresh());
    throw e;
  }
  if (out.kind === 'ok') {
    event.cookies.set(FLASH_NAME, flashChecked(), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 120 });
    redirect(303, '/reviews');
  }
  if (out.kind === 'moved') return st(409, 'moved', flow.fresh());
  const p = plain(out);
  return p ? st(p.status, p.screen, flow.fresh()) : st(403, 'refused', flow.fresh());
}

export const reviewsActions = { checked: (e: SendEvent) => stillRight(e) };
