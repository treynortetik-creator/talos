import { error, fail, redirect } from '@sveltejs/kit';
import { FLASH_NAME, flashSent } from '../flash.ts';
import { checkNew, proposalBody, readNewForm, type NewErrors, type NewValues, type SendMode } from '../newpage.ts';
import { DRAFT_SECRET } from './draft-secret.ts';
import { deviceKey } from './devicekey.ts';
import { issue, spend } from './formtoken.ts';
import type { ListKind } from '../places.ts';
import { CoreError } from './core.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { isPageId } from '../links.ts';
import { placeIdOf, type ListEvent } from './places-load.ts';
import { PATHS } from './paths.ts';
import { createProposal } from './proposalwrite.ts';
import { parsePlace } from './validate-places.ts';
import { parseMe } from './validate.ts';

/** Where "New page" lands when it cannot be made here: the list it belongs to. */
const back = (kind: ListKind): string => `/${kind}`;

/** The new-page form: what the person may do here (publish, or suggest), from the place. A person in no team, or who may do neither, is sent back to the list. */
export async function loadNew(event: Omit<ListEvent, 'parent'> & { parent: () => Promise<{ shell: import('./types.ts').PublicShell; formKey: string }> }, kind: ListKind) {
  const session = requireSession(event);
  const { shell, formKey: who } = await event.parent();
  const id = placeIdOf(shell, kind);
  if (!id) redirect(303, back(kind));
  let info;
  try {
    const raw = await coreFor(session).get(PATHS.place(id));
    info = checked(() => parsePlace(raw));
  } catch (e) {
    failWith(e, event);
  }
  if (!info.can.addPage && !info.can.suggestPage) redirect(303, back(kind));
  return {
    kind,
    name: info.name,
    canPublish: info.can.addPage,
    // "Ask another curator first" is offered only when there is another curator to ask
    canAsk: info.can.addPage && info.curators.some((c) => !c.me),
    sections: info.sections,
    // a one-use token for this form: a second post of it, with scripts off, is not sent again
    token: issue(DRAFT_SECRET, who, `new-${kind}`),
  };
}

type SendEvent = Parameters<typeof requireSession>[0] & { request: Request; cookies: { set: (n: string, v: string, o: Record<string, unknown>) => void } };

/** An answer that stays on the form: the person's words, the screen that says what happened, the action they pressed (for "Try sending again") and the form's token. */
const stay = (status: number, screen: string, values: NewValues, mode: SendMode | null, token: string | null, more: { errors?: NewErrors; missing?: number } = {}) =>
  fail(status, { screen, values, errors: more.errors ?? {}, missing: more.missing ?? 0, mode, token });

/**
 * One send of the new-page form. The checks come first (nothing is sent for a page without its source and the day of it: web/README rule 4); then the person is
 * asked of Nyx and the form's token is spent (a form is sent once); then POST /api/proposals with the browser's own Origin. A published page opens; a suggestion
 * goes to the list with a one-line note. Whatever happens, the words stay with the person: every answer that is not a redirect carries them, and a token
 * that was used before is never a redirect (the first send may have failed: it says so, and the draft stays).
 */
async function send(event: SendEvent, kind: ListKind, mode: SendMode) {
  const fd = await event.request.formData();
  const values = readNewForm(fd);
  const posted = typeof fd.get('token') === 'string' ? (fd.get('token') as string) : null;
  const { errors, missing } = checkNew(values);
  // (a person who is signed out keeps their words, and the draft with them on the device, with the way back in)
  if (!event.locals.session) return stay(401, 'signedout', values, mode, posted);
  if (Object.keys(errors).length) return stay(422, 'invalid', values, mode, posted, { errors, missing });
  const core = coreFor(event.locals.session);
  let who: string;
  let teamId = '';
  try {
    // who is asking, and the team they are in, as the core says it now (a read: nothing was sent when it fails, and the token is not spent)
    const rawMe = await core.get(PATHS.me);
    const me = checked(() => parseMe(rawMe));
    who = deviceKey(DRAFT_SECRET, me.person.id);
    teamId = me.teamId;
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    return stay(e.kind === 'signed_out' ? 401 : 503, e.kind === 'signed_out' ? 'signedout' : 'failed', values, mode, posted);
  }
  const fresh = () => issue(DRAFT_SECRET, who, `new-${kind}`);
  if (kind === 'team' && !teamId) return stay(404, 'noteam', values, mode, fresh());
  // a form is sent once: a token that is not ours is refused; one that was used before is "may have been sent" (never a redirect, and the words and the draft stay)
  const used = spend(DRAFT_SECRET, who, `new-${kind}`, posted);
  if (used === 'refused') return stay(403, 'refused', values, mode, fresh());
  if (used === 'again') return stay(503, 'unsure', values, mode, fresh());
  let result;
  try {
    result = await createProposal(core, proposalBody(values, kind, teamId, mode), event.request.headers.get('origin'));
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    return stay(e.kind === 'signed_out' ? 401 : 503, e.kind === 'signed_out' ? 'signedout' : 'unsure', values, mode, fresh());
  }
  switch (result.kind) {
    case 'made':
      if (mode === 'publish' && result.pageId !== null && isPageId(result.pageId)) redirect(303, `/page/${result.pageId}`);
      // sent for approval (or a publish whose answer could not be read: the page is there, or waiting; it is not made a second time)
      event.cookies.set(FLASH_NAME, flashSent(result.reviewer), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 120 });
      redirect(303, back(kind));
    case 'invalid':
      return stay(422, 'invalid', values, mode, fresh(), { errors: result.errors });
    case 'gone':
      return stay(404, 'gone', values, mode, fresh());
    case 'refused':
      return stay(403, 'refused', values, mode, fresh());
    case 'unsure':
      return stay(503, 'unsure', values, mode, fresh());
    default:
      // (a connect failure: nothing was sent, and the token is the person's again in a new one)
      return stay(503, 'failed', values, mode, fresh());
  }
}

/** Enter in a box presses the form's first button. That one is a button that sends nothing: the words stay as they are, with the token they came with. */
async function stayPut(event: SendEvent) {
  const fd = await event.request.formData();
  const token = fd.get('token');
  return { screen: 'none', values: readNewForm(fd), errors: {}, missing: 0, mode: null, token: typeof token === 'string' ? token : null };
}

export const newActions = (kind: ListKind) => ({
  publish: (event: SendEvent) => send(event, kind, 'publish'),
  ask: (event: SendEvent) => send(event, kind, 'ask'),
  suggest: (event: SendEvent) => send(event, kind, 'suggest'),
  stay: (event: SendEvent) => stayPut(event),
});
