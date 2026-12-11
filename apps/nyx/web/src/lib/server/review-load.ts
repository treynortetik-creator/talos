// /reviews/:id: one suggested change, and what the person may do with it (docs/API.md 11.4, 11.5, 11.10): approve it, ask a question, reject it with a reason, or,
// for their own, approve it, leave it, take it back. Every decision names the revision the person read. A decision that meets another one, a change of words, a
// moved page or a writer who has left is not an error page: the screen says what happened and the person's words stay.
import { error, fail, redirect } from '@sveltejs/kit';
import { checkNote, decideBody, readNote, type Decision } from '../decision.ts';
import { isPageId } from '../links.ts';
import { beatenOf, outcomeOf, reviewKind } from '../reviewsview.ts';
import { readVersion } from '../suggest.ts';
import { CoreError } from './core.ts';
import { REVIEWS_ON } from './flags.ts';
import { plain, prepare, tokenFor, type Screen } from './formflow.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { PATHS } from './paths.ts';
import { act } from './proposalact.ts';
import type { ProposalView } from './types-reviews.ts';
import { parseProposalList, parseProposalView } from './validate-reviews.ts';
import { parsePage } from './validate.ts';

type LoadEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; parent: () => Promise<{ formKey: string }> };
type SendEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; request: Request };

export async function loadReview(event: LoadEvent) {
  const { params } = event;
  if (!REVIEWS_ON || !isPageId(params.id)) error(404, { message: 'failed' });
  const session = requireSession(event);
  const { formKey: who } = await event.parent();
  const core = coreFor(session);
  let view: ProposalView;
  try {
    const raw = await core.get(PATHS.proposal(params.id));
    view = checked(() => parseProposalView(raw));
  } catch (e) {
    failWith(e, event);
  }
  const kind = reviewKind(view.proposal);
  // a person who only suggested it has the suggestion's own page
  if (kind === 'mineOnly') {
    if (view.proposal.proposer.me) redirect(303, `/suggestion/${params.id}`);
    error(404, { message: 'failed' });
  }
  // (a suggester with nothing of their own to decide here has the suggestion's own page, whatever became of it)
  if (view.proposal.proposer.me && view.proposal.decideAs.length === 0) redirect(303, `/suggestion/${params.id}`);
  // The owner's name, for the sentences about your own change (the proposal names who was asked, not who owns the page): from the page, when it can be read.
  let owner: string | null = null;
  if ((kind === 'own' || kind === 'ownDone') && view.proposal.page) {
    try {
      const raw = await core.get(PATHS.page(view.proposal.page.id));
      const page = checked(() => parsePage(raw));
      owner = page.owner && !page.owner.me ? page.owner.name : null;
    } catch (e) {
      if (e instanceof CoreError && e.kind === 'signed_out') failWith(e, event);
    }
  }
  // "Next review": the oldest other one waiting, when there is one
  let nextId: string | null = null;
  if (kind !== 'open' && kind !== 'own') {
    try {
      const raw = await core.get(PATHS.proposalList('waiting', 5));
      nextId = checked(() => parseProposalList(raw)).items.find((r) => r.id !== params.id)?.id ?? null;
    } catch (e) {
      if (e instanceof CoreError && e.kind === 'signed_out') failWith(e, event);
    }
  }
  return { view, kind, owner, nextId, now: new Date().toISOString(), token: tokenFor(who, `review-${params.id}`) };
}

type Mode = 'ask' | 'reject' | 'none' | 'withdraw' | Decision;
export type Beaten = { did: string; /* 'unknown' when the core did not say */ who: string | null; asOwner: boolean | null; at: string | null };
const stay = (status: number, screen: Screen | 'moved' | 'changed' | 'left' | 'beaten' | 'sub', mode: Mode, note: string, token: string | null, more: { error?: string; beaten?: Beaten | null; revision?: number | null } = {}) =>
  // `revision` is the one the person read: it goes back with every answer, so the form never takes a newer one for it
  fail(status, { screen, mode, note, token, error: more.error ?? null, beaten: more.beaten ?? null, revision: more.revision ?? null });

async function decide(event: SendEvent, decision: Decision) {
  const { params, request } = event;
  if (!REVIEWS_ON || !isPageId(params.id)) error(404, { message: 'failed' });
  const id = params.id;
  const fd = await request.formData();
  const note = readNote(fd);
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  const revision = readVersion(fd, 'revision');
  const st = (status: number, screen: Screen | 'moved' | 'changed' | 'left' | 'beaten', token: string | null, more: { error?: string; beaten?: Beaten | null } = {}) => stay(status, screen, decision, note, token, { ...more, revision });
  const flow = await prepare(event.locals, `review-${id}`, posted);
  if (flow === 'signedout') return st(401, 'signedout', posted);
  if (flow === 'failed') return st(503, 'failed', posted);
  if (revision === null) error(400, { message: 'failed' });
  const code = checkNote(decision, note);
  if (code) return st(422, 'invalid', posted, { error: code });
  const used = flow.spend();
  if (used === 'refused') return st(403, 'refused', flow.fresh());
  if (used === 'again') return st(503, 'unsure', flow.fresh());
  let out;
  try {
    out = await act(flow.core, 'POST', PATHS.proposalDecide(id), decideBody(decision, note, revision), request.headers.get('origin'));
  } catch (e) {
    if (e instanceof CoreError) return st(401, 'signedout', flow.fresh());
    throw e;
  }
  // done (or done and not readable: it is not done again): the review as it is now, which says what happened
  if (out.kind === 'ok') redirect(303, `/reviews/${id}`);
  if (out.kind === 'moved') return st(409, 'moved', flow.fresh());
  if (out.kind === 'invalid') return st(422, 'invalid', flow.fresh(), { error: 'bad' });
  if (out.kind === 'decided') {
    if (out.code === 'proposal_changed') return st(409, 'changed', flow.fresh());
    if (out.code === 'proposer_left') return st(409, 'left', flow.fresh());
    // someone else decided first: who, as what, and when
    const o = out.proposal ? outcomeOf(out.proposal) : null;
    return st(409, 'beaten', flow.fresh(), { beaten: beatenOf(o) });
  }
  const p = plain(out);
  return p ? st(p.status, p.screen, flow.fresh()) : st(403, 'refused', flow.fresh());
}

async function withdraw(event: SendEvent) {
  const { params, request } = event;
  if (!REVIEWS_ON || !isPageId(params.id)) error(404, { message: 'failed' });
  const fd = await request.formData();
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  const revision = readVersion(fd, 'revision');
  const st = (status: number, screen: Screen | 'beaten', token: string | null, beaten: Beaten | null = null) => stay(status, screen, 'withdraw', '', token, { beaten, revision });
  const flow = await prepare(event.locals, `review-${params.id}`, posted);
  if (flow === 'signedout') return st(401, 'signedout', posted);
  if (flow === 'failed') return st(503, 'failed', posted);
  const used = flow.spend();
  if (used === 'refused') return st(403, 'refused', flow.fresh());
  if (used === 'again') return st(503, 'unsure', flow.fresh());
  let out;
  try {
    out = await act(flow.core, 'POST', PATHS.proposalWithdraw(params.id), {}, request.headers.get('origin'));
  } catch (e) {
    if (e instanceof CoreError) return st(401, 'signedout', flow.fresh());
    throw e;
  }
  if (out.kind === 'ok') redirect(303, `/reviews/${params.id}`);
  // already decided: by whom, and what, as the core says (never guessed)
  if (out.kind === 'decided') return st(409, 'beaten', flow.fresh(), beatenOf(out.proposal ? outcomeOf(out.proposal) : null));
  if (out.kind === 'moved') return st(409, 'beaten', flow.fresh(), beatenOf(null));
  const p = plain(out);
  return p ? st(p.status, p.screen, flow.fresh()) : st(403, 'refused', flow.fresh());
}

/** The question box, the reason box, and the way back: they send nothing. The words stay as they are, with the token they came with. */
async function sub(event: SendEvent, mode: Mode) {
  requireSession(event);
  const fd = await event.request.formData();
  const token = fd.get('token');
  return { screen: 'none' as Screen, mode, note: readNote(fd), token: typeof token === 'string' ? token : null, error: null as string | null, beaten: null as Beaten | null, revision: readVersion(fd, 'revision') };
}

/**
 * "I have read it again": the words stay, and the revision they are sent against becomes the one the screen SHOWS (`shown`), nothing newer: a proposal that moved
 * again in between is met by the next send, which the core refuses, and the screen says so again. Nothing is fetched, so nothing can fail but being signed out.
 */
async function reread(event: SendEvent) {
  if (!REVIEWS_ON || !isPageId(event.params.id)) error(404, { message: 'failed' });
  const fd = await event.request.formData();
  const token = fd.get('token');
  const shown = readVersion(fd, 'shown');
  const m = fd.get('mode');
  const mode = (m === 'ask' || m === 'reject' ? m : 'none') as Mode;
  const note = readNote(fd);
  const tok = typeof token === 'string' ? token : null;
  if (!event.locals.session) return stay(401, 'signedout', mode, note, tok, { revision: shown });
  if (shown === null) error(400, { message: 'failed' });
  return { screen: 'none' as Screen, mode, note, token: tok, error: null as string | null, beaten: null as Beaten | null, revision: shown, act: 'reread' as string | null };
}

export const reviewActions = {
  approve: (e: SendEvent) => decide(e, 'approve'),
  ask: (e: SendEvent) => decide(e, 'ask'),
  reject: (e: SendEvent) => decide(e, 'reject'),
  withdraw: (e: SendEvent) => withdraw(e),
  askScreen: (e: SendEvent) => sub(e, 'ask'),
  rejectScreen: (e: SendEvent) => sub(e, 'reject'),
  back: (e: SendEvent) => sub(e, 'none'),
  reread: (e: SendEvent) => reread(e),
  stay: (e: SendEvent) => sub(e, 'none'),
};
