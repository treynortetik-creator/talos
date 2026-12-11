// /page/:id/suggest: the form for a change to a shared page, and its sends (docs/API.md 11.9). The checks come first (nothing is sent for a change without its
// reason, its source and the day of it: UI-SPEC rule 4); then the person is asked of Nyx and the form's token is spent (a form is sent once); then POST
// /api/proposals with the browser's own Origin. Whatever happens, the words stay with the person: every answer that is not a redirect carries them.
import { error, fail, redirect } from '@sveltejs/kit';
import { dayOf, formatDay } from '../dates.ts';
import { readN } from '../history.ts';
import { isPageId } from '../links.ts';
import { checkSuggest, readSuggestForm, readVersion, suggestBody, type SuggestErrors, type SuggestKey, type SuggestValues } from '../suggest.ts';
import { CoreError } from './core.ts';
import { plain, prepare, tokenFor, type Screen } from './formflow.ts';
import { HISTORY_ON } from './flags.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { PATHS } from './paths.ts';
import { act, type Fields } from './proposalact.ts';
import type { Page } from './types.ts';
import { parseVersionView } from './validate-history.ts';
import { parseDeciders, parseWrapped } from './validate-reviews.ts';
import { W } from '../words.ts';
import { parsePage } from './validate.ts';

/** The older version these words began as (History's "Suggest bringing this back"): only while History is on, and only a version below the one the words are written against. */
const readFrom = (fd: FormData, base: number | null): number | null => {
  const n = HISTORY_ON ? readVersion(fd, 'brought_back_from') : null;
  return n !== null && (base === null || n < base) ? n : null;
};

type Parent = () => Promise<{ shell: import('./types.ts').PublicShell; formKey: string }>;
type LoadEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; parent: Parent };
type SendEvent = Parameters<typeof requireSession>[0] & { params: { id: string }; request: Request };

export type Mode = 'owner' | 'curator' | 'member';

/** The page as it is now, for the left panel and the sentences of "What happens next". */
export async function loadSuggest(event: LoadEvent) {
  const { params } = event;
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const session = requireSession(event);
  const { formKey: who, shell } = await event.parent();
  let page: Page;
  let others: string[];
  try {
    const raw = await coreFor(session).get(PATHS.page(params.id));
    page = checked(() => parsePage(raw));
    const deciders = checked(() => parseDeciders(raw));
    others = deciders.filter((d) => d.role === 'curator' && !d.me && d.name !== page.owner?.name).map((d) => d.name);
  } catch (e) {
    failWith(e, event);
  }
  // A page of mine, or a place the person only reads, takes no suggestion: back to the page
  if (!page.can.propose) redirect(303, `/page/${params.id}`);
  const mode: Mode = page.can.decide ? (page.owner?.me ? 'owner' : 'curator') : 'member';
  // "Suggest bringing this back" (History, only while it is on): the words of an older version of this page, and the reason "Bring back the [date] version". The person still sends it.
  let from: { n: number; body: string; reason: string } | null = null;
  const asked = HISTORY_ON ? readN(event.url.searchParams.get('from')) : null;
  if (asked !== null && asked < page.version) {
    try {
      const raw = await coreFor(session).get(PATHS.version(params.id, asked));
      const v = checked(() => parseVersionView(raw)).version;
      if (v.version === asked) from = { n: asked, body: v.body, reason: W.history.reason(formatDay(dayOf(v.at, shell.zone))) };
    } catch (e) {
      // a version that is not there is no prefill; anything else that goes wrong is the screen's
      if (!(e instanceof CoreError && e.kind === 'not_found')) failWith(e, event);
    }
  }
  return {
    mode,
    from,
    page: { id: page.id, title: page.title, body: page.body, version: page.version, updatedAt: page.updatedAt, by: page.updatedBy ? (page.updatedBy.me ? 'You' : page.updatedBy.name) : null, team: page.placeName },
    owner: page.owner?.name ?? null,
    curators: others,
    now: new Date().toISOString(),
    // the person's own day, as Mine reckons it: the day of the source starts as today, and stays theirs to change
    today: dayOf(new Date().toISOString(), shell.zone),
    token: tokenFor(who, `suggest-${page.id}`),
  };
}

const KEY: Record<string, SuggestKey> = { 'changes.body': 'body', changes: 'changes', reason: 'reason', 'source.text': 'sourceText', 'source.date': 'sourceDate', 'source.link': 'sourceLink', review_by: 'reviewBy', source: 'sourceText', reviewer_id: 'reviewer' };
function fieldErrors(fields: Fields): SuggestErrors {
  const out: SuggestErrors = {};
  for (const f of fields) {
    let key = KEY[f.field] ?? 'other';
    // nobody to ask is only said for "required"; any other word about the person asked is no field of ours
    if (key === 'reviewer' && f.code !== 'required') key = 'other';
    out[key] ??= f.code;
  }
  return out;
}

/** The page as the core sent it in a 409: what the form shows beside the person's words. */
const currentOf = (p: Page) => ({ version: p.version, body: p.body, at: p.updatedAt, who: p.updatedBy ? (p.updatedBy.me ? 'You' : p.updatedBy.name) : null });

/** An answer that stays on the form: the person's words, the screen that says what happened, and the form's token. */
const stay = (status: number, screen: Screen | 'moved', values: SuggestValues, token: string | null, more: { errors?: SuggestErrors; missing?: number; current?: ReturnType<typeof currentOf>; mode?: string; base?: number | null; from?: number | null } = {}) =>
  // `base` is the version the person began writing on: it goes back with every answer, so the form never takes a newer one for it
  fail(status, { screen, values, errors: more.errors ?? {}, missing: more.missing ?? 0, token, current: more.current ?? null, mode: more.mode ?? (null as string | null), base: more.base ?? null, from: more.from ?? null });

async function send(event: SendEvent, mode: 'approve' | 'send') {
  const { params, request } = event;
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const fd = await request.formData();
  const values = readSuggestForm(fd);
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  const base = readVersion(fd);
  // the older version these words began as (History), when they did: it goes back with every answer, and into the proposal
  const from = readFrom(fd, base);
  // every answer that stays carries the button that was pressed (for [Try sending again] with scripts off)
  const stay_ = (status: number, screen: Screen | 'moved', token: string | null, more: Parameters<typeof stay>[4] = {}) => stay(status, screen, values, token, { ...more, mode, base, from });
  // (a person who is signed out keeps their words, and the draft with them on the device, with the way back in)
  const flow = await prepare(event.locals, `suggest-${params.id}`, posted);
  if (flow === 'signedout') return stay_(401, 'signedout', posted);
  if (flow === 'failed') return stay_(503, 'failed', posted);
  if (base === null) error(400, { message: 'failed' });
  // the page as it is now: what the words are compared with, and the version the form was made against
  let page: Page;
  try {
    const raw = await flow.core.get(PATHS.page(params.id));
    page = checked(() => parsePage(raw));
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    return e.kind === 'signed_out' ? stay_(401, 'signedout', posted) : e.kind === 'not_found' || e.kind === 'not_allowed' ? stay_(404, 'gone', posted) : stay_(503, 'failed', posted);
  }
  if (!page.can.propose) return stay_(403, 'refused', posted);
  // the page moved while the person wrote: nothing is sent, whatever else is wrong; their words stay, beside the page as it is now, and the version they began on is the one named
  if (page.version !== base) return stay_(409, 'moved', posted, { current: currentOf(page) });
  // (the person asked to approve at once, and the server says they may not: nothing is sent)
  if (mode === 'approve' && !page.can.decide) return stay_(403, 'refused', posted);
  const { errors, missing } = checkSuggest(values, page.body);
  if (Object.keys(errors).length) return stay_(422, 'invalid', posted, { errors, missing, current: currentOf(page) });
  const used = flow.spend();
  if (used === 'refused') return stay_(403, 'refused', flow.fresh());
  if (used === 'again') return stay_(503, 'unsure', flow.fresh());
  let out;
  try {
    out = await act(flow.core, 'POST', PATHS.proposals, suggestBody(values, params.id, base, mode === 'approve', from), request.headers.get('origin'));
  } catch (e) {
    if (e instanceof CoreError) return stay_(401, 'signedout', flow.fresh());
    throw e;
  }
  if (out.kind === 'ok') {
    try {
      const made = checked(() => parseWrapped(out.value));
      if (!isPageId(made.id)) throw new CoreError('failed');
      redirect(303, `/suggestion/${made.id}`);
    } catch (e) {
      if (e instanceof CoreError) return stay_(503, 'unsure', flow.fresh()); // it was made, and its answer cannot be read: never made a second time
      throw e;
    }
  }
  if (out.kind === 'invalid') return stay_(422, 'invalid', flow.fresh(), { errors: fieldErrors(out.fields) });
  if (out.kind === 'moved') {
    // the core's answer may not carry the page: then it is read again, and when that fails too the page is known to be newer than the one the person began on
    let cur = out.page ? currentOf(out.page) : null;
    if (!cur) {
      try {
        const raw = await flow.core.get(PATHS.page(params.id));
        cur = currentOf(checked(() => parsePage(raw)));
      } catch {
        cur = { ...currentOf(page), version: Math.max(page.version, base) + 1 };
      }
    }
    return stay_(409, 'moved', flow.fresh(), { current: cur });
  }
  const p = plain(out);
  // (a 409 that is not about the page says nothing was made)
  return p ? stay_(p.status, p.screen, flow.fresh()) : stay_(403, 'refused', flow.fresh());
}

/** Enter in a box presses the form's first button. That one sends nothing: the words stay as they are, with the token they came with. */
async function stayPut(event: SendEvent) {
  const fd = await event.request.formData();
  const token = fd.get('token');
  return { screen: 'none' as Screen, values: readSuggestForm(fd), errors: {} as SuggestErrors, missing: 0, token: typeof token === 'string' ? token : null, current: null, mode: null as string | null, base: readVersion(fd), from: readFrom(fd, readVersion(fd)) };
}

/**
 * "Suggest a change with this reason", "Suggest it again": the form, opened with words that were written somewhere else. A body left empty is the page's own.
 * Nothing is sent.
 */
async function start(event: SendEvent) {
  requireSession(event);
  const fd = await event.request.formData();
  return { screen: 'none' as Screen, values: readSuggestForm(fd), errors: {} as SuggestErrors, missing: 0, token: null as string | null, current: null, mode: 'start' as string | null, base: null as number | null, from: readFrom(fd, null) };
}

/**
 * "Keep my words on the new version": the words stay, and the version they are written against becomes the page the person was SHOWN (`shown`), nothing newer.
 * When the core has a newer one still, it is "moved" again, with that page, and the version stays. Nothing is sent. The words are kept whatever the core says.
 */
async function rebase(event: SendEvent) {
  const { params, request } = event;
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const fd = await request.formData();
  const values = readSuggestForm(fd);
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  const base = readVersion(fd);
  const shown = readVersion(fd, 'shown');
  if (base === null || shown === null) error(400, { message: 'failed' });
  const from = readFrom(fd, base);
  const st = (status: number, screen: Screen | 'moved', more: Parameters<typeof stay>[4] = {}) => stay(status, screen, values, posted, { ...more, mode: 'rebase', base, from });
  const flow = await prepare(event.locals, `suggest-${params.id}`, posted);
  if (flow === 'signedout') return st(401, 'signedout');
  if (flow === 'failed') return st(503, 'failed');
  let page: Page;
  try {
    const raw = await flow.core.get(PATHS.page(params.id));
    page = checked(() => parsePage(raw));
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    return e.kind === 'signed_out' ? st(401, 'signedout') : e.kind === 'not_found' || e.kind === 'not_allowed' ? st(404, 'gone') : st(503, 'failed');
  }
  if (page.version !== shown) return st(409, 'moved', { current: currentOf(page) });
  return { screen: 'none' as Screen, values, errors: {} as SuggestErrors, missing: 0, token: posted, current: currentOf(page), mode: 'rebase' as string | null, base: shown, from };
}

export const suggestActions = {
  rebase: (event: SendEvent) => rebase(event),
  approve: (event: SendEvent) => send(event, 'approve'),
  send: (event: SendEvent) => send(event, 'send'),
  stay: (event: SendEvent) => stayPut(event),
  start: (event: SendEvent) => start(event),
};
