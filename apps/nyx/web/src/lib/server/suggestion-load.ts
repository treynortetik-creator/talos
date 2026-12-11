// /suggestion/:id: a suggestion the person made, where it is, and what they can do with it (docs/API.md 11.4 to 11.7, 11.10): approve it themselves (an owner or
// curator), take it back, answer a question, or send it again. Sends follow the same rules as the suggest form: checks first, the one-use token, the browser's own
// Origin, and the words kept whatever the answer.
import { error, fail, redirect } from '@sveltejs/kit';
import { answerBody, checkAnswer, decideBody, readAnswer, resubmitBody } from '../decision.ts';
import { isPageId } from '../links.ts';
import { readVersion } from '../suggest.ts';
import { CoreError } from './core.ts';
import { plain, prepare, tokenFor, type Screen } from './formflow.ts';
import { REVIEWS_ON } from './flags.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { PATHS } from './paths.ts';
import { act } from './proposalact.ts';
import { parseBare, parseProposalView, parseWrapped } from './validate-reviews.ts';
import { parsePage } from './validate.ts';
import type { ProposalView } from './types-reviews.ts';

type LoadEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; parent: () => Promise<{ formKey: string }> };
type SendEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; request: Request };

export async function loadSuggestion(event: LoadEvent) {
  const { params } = event;
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const session = requireSession(event);
  const { formKey: who } = await event.parent();
  let view: ProposalView;
  try {
    const raw = await coreFor(session).get(PATHS.proposal(params.id));
    view = checked(() => parseProposalView(raw));
  } catch (e) {
    failWith(e, event);
  }
  // somebody else's suggestion is theirs to read on the review screen; with Reviews off there is none
  if (!view.proposal.proposer.me) {
    if (!REVIEWS_ON) error(404, { message: 'failed' });
    redirect(303, `/reviews/${params.id}`);
  }
  // The page's owner (the proposal names who was asked, which is not always the owner): for "until [owner] or a curator approves it" and "[owner] has been told"
  let owner: string | null = null;
  if (view.proposal.page) {
    try {
      const raw = await coreFor(session).get(PATHS.page(view.proposal.page.id));
      const page = checked(() => parsePage(raw));
      owner = page.owner && !page.owner.me ? page.owner.name : null;
    } catch (e) {
      if (e instanceof CoreError && e.kind === 'signed_out') failWith(e, event);
    }
  }
  return { view, owner, now: new Date().toISOString(), token: tokenFor(who, `suggestion-${params.id}`) };
}

type Kind = 'approve' | 'answer' | 'resubmit' | 'withdraw';
const stay = (status: number, screen: Screen | 'moved' | 'decided', more: { answer?: string; words?: string; token: string | null; mode: string; error?: string }) =>
  fail(status, { screen, answer: more.answer ?? '', words: more.words ?? '', token: more.token, mode: more.mode, error: more.error ?? null });

async function run(event: SendEvent, kind: Kind) {
  const { params, request } = event;
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const id = params.id;
  const fd = await request.formData();
  const { answer, words } = readAnswer(fd);
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  const revision = readVersion(fd, 'revision');
  const st = (status: number, screen: Screen | 'moved' | 'decided', token: string | null, error?: string) => stay(status, screen, { answer, words, token, mode: kind, error });
  const flow = await prepare(event.locals, `suggestion-${id}`, posted);
  if (flow === 'signedout') return st(401, 'signedout', posted);
  if (flow === 'failed') return st(503, 'failed', posted);
  // the proposal as it is now: whether the words changed, and the revision a decision names
  let view: ProposalView;
  try {
    const raw = await flow.core.get(PATHS.proposal(id));
    view = checked(() => parseProposalView(raw));
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    return e.kind === 'signed_out' ? st(401, 'signedout', posted) : e.kind === 'not_found' || e.kind === 'not_allowed' ? st(404, 'gone', posted) : st(503, 'failed', posted);
  }
  const proposed = view.proposedBody ?? view.baseBody ?? '';
  if (kind === 'answer') {
    const code = checkAnswer(answer, words);
    if (code) return st(422, 'invalid', posted, code);
  }
  if (kind === 'approve' && revision === null) error(400, { message: 'failed' });
  const used = flow.spend();
  if (used === 'refused') return st(403, 'refused', flow.fresh());
  if (used === 'again') return st(503, 'unsure', flow.fresh());
  const origin = request.headers.get('origin');
  let out;
  try {
    out =
      kind === 'approve' ? await act(flow.core, 'POST', PATHS.proposalDecide(id), decideBody('approve', '', revision as number), origin)
      : kind === 'answer' ? await act(flow.core, 'POST', PATHS.proposalAnswer(id), answerBody(answer, words, proposed), origin)
      : kind === 'resubmit' ? await act(flow.core, 'POST', PATHS.proposalResubmit(id), resubmitBody(words, proposed), origin)
      : await act(flow.core, 'POST', PATHS.proposalWithdraw(id), {}, origin);
  } catch (e) {
    if (e instanceof CoreError) return st(401, 'signedout', flow.fresh());
    throw e;
  }
  if (out.kind === 'ok') {
    let to = id;
    try {
      // (a new copy has its own page; every other answer is this suggestion, as it is now)
      if (kind === 'resubmit') {
        to = checked(() => parseWrapped(out.value)).id;
        if (!isPageId(to)) throw new CoreError('failed');
      }
      else if (kind === 'withdraw' || kind === 'answer') checked(() => parseBare(out.value));
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      if (kind === 'resubmit') return st(503, 'unsure', flow.fresh()); // it was made, and its answer cannot be read: never made a second time
    }
    redirect(303, `/suggestion/${to}`);
  }
  if (out.kind === 'moved') return st(409, 'moved', flow.fresh());
  if (out.kind === 'decided') return st(409, 'decided', flow.fresh());
  if (out.kind === 'invalid') return st(422, 'invalid', flow.fresh(), 'bad');
  const p = plain(out);
  return p ? st(p.status, p.screen, flow.fresh()) : st(403, 'refused', flow.fresh());
}

/** Enter in a box presses the form's first button: it sends nothing, and the words stay with the token they came with. */
async function stayPut(event: SendEvent) {
  const fd = await event.request.formData();
  const { answer, words } = readAnswer(fd);
  const token = fd.get('token');
  return { screen: 'none' as Screen, answer, words, token: typeof token === 'string' ? token : null, mode: 'stay', error: null as string | null };
}

export const suggestionActions = {
  approve: (e: SendEvent) => run(e, 'approve'),
  answer: (e: SendEvent) => run(e, 'answer'),
  resubmit: (e: SendEvent) => run(e, 'resubmit'),
  withdraw: (e: SendEvent) => run(e, 'withdraw'),
  stay: (e: SendEvent) => stayPut(e),
};
