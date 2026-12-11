import { error, fail, redirect } from '@sveltejs/kit';
import { FLASH_NAME, flashSaved } from '#lib/flash.ts';
import { isPageId } from '#lib/links.ts';
import { changedFields, mergeBoth, putBody, readForm, valuesOf, whatChanged } from '#lib/pageform.ts';
import { CoreError } from '#lib/server/core.ts';
import { coreFor, failWith } from '#lib/server/load.ts';
import { getPage } from '#lib/server/page-load.ts';
import { savePage } from '#lib/server/pagewrite.ts';
import { W } from '#lib/words.ts';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

const now = (): string => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

export const load: PageServerLoad = async (event) => {
  const { params, locals } = event;
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const r = await getPage(locals, params.id);
  if (!r.ok) failWith(r.error, event);
  // Only my own pages can be edited here. A page I may read but not change is shown, not refused (the server decides again on every save).
  if (!r.page.can.edit) redirect(303, `/page/${params.id}`);
  return { page: r.page, openedAt: now() };
};

const toPage = (id: string): string => `/page/${id}`;

type Form = ReturnType<typeof readForm>;
/** What every answer that stays on the editor carries: the person's words, the version they started from, and when they began. */
const carry = (f: Form, fallbackBase: number) => ({ values: f.values, baseVersion: f.baseVersion ?? fallbackBase, startedAt: f.startedAt ?? now(), hadReview: f.hadReview });

/** Signed out, on a form post: the words stay (and the draft with them on the device), with the way back in. Nothing is redirected away. */
const signedOut = (f: Form) => fail(401, { screen: 'signedout' as const, ...carry(f, 0) });

async function save(event: RequestEvent, useCurrent: boolean) {
  const { request, params, cookies } = event;
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const f = readForm(await request.formData());
  if (!event.locals.session) return signedOut(f);
  const base = useCurrent ? f.currentVersion : f.baseVersion;
  if (base === null) error(400, { message: 'failed' });
  const core = coreFor(event.locals.session);
  // what the page was, to know whether a write that made no new version (dates only) still changed something
  const before = await getPage(event.locals, params.id);
  let result;
  try {
    result = await savePage(core, params.id, putBody(f.values, base, f.hadReview), request.headers.get('origin'));
  } catch (e) {
    if (e instanceof CoreError && e.kind === 'signed_out') return signedOut(f);
    throw e;
  }
  const words = carry(f, base);
  switch (result.kind) {
    case 'saved': {
      // "Saved" only when it is known that something changed: a write that made no new version (dates only) still did, and when the page could not be read
      // beforehand (or the answer cannot be read) nothing can be claimed, so the page opens without the note
      const changed = before.ok && result.page !== null && (result.changed || changedFields(valuesOf(before.page), valuesOf(result.page)).length > 0);
      if (changed) cookies.set(FLASH_NAME, flashSaved(params.id), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 120 });
      redirect(303, toPage(params.id));
    }
    case 'gone':
      error(404, { message: 'failed' });
    case 'invalid':
      return fail(422, { screen: 'invalid' as const, ...words, errors: result.errors });
    case 'conflict': {
      const p = result.page;
      return fail(409, {
        screen: 'conflict' as const,
        ...words,
        conflict: { version: result.version, who: p.updatedBy ? (p.updatedBy.me ? W.you : p.updatedBy.name) : null, at: p.updatedAt, saved: valuesOf(p) },
      });
    }
    // refused (403) and failed (no network, 5xx) are both a save that did not happen: the words stay, the draft stays
    case 'refused':
      return fail(403, { screen: 'failed' as const, ...words });
    default:
      return fail(503, { screen: 'failed' as const, ...words });
  }
}

/** The other actions: no session is "signed out" with the words kept; a core that says 401 is the same. */
async function withPage<T>(event: RequestEvent, f: Form, run: (page: Awaited<ReturnType<typeof getPage>> & { ok: true }) => T): Promise<T | ReturnType<typeof signedOut>> {
  if (!event.locals.session) return signedOut(f);
  const r = await getPage(event.locals, event.params.id);
  if (!r.ok) {
    if (r.error instanceof CoreError && r.error.kind === 'signed_out') return signedOut(f);
    failWith(r.error, event);
  }
  return run(r as Awaited<ReturnType<typeof getPage>> & { ok: true });
}

export const actions: Actions = {
  save: (event) => save(event, false),
  // "Keep what I wrote" after a conflict: the same save, from the version that is there now
  keepMine: (event) => save(event, true),
  // "Discard changes", and "Keep the saved one" after a conflict: asks first, naming what would be lost. Nothing changed, nothing to lose.
  discard: async (event) => {
    if (!isPageId(event.params.id)) error(404, { message: 'failed' });
    const f = readForm(await event.request.formData());
    return withPage(event, f, (r) => {
      const changed = changedFields(valuesOf(r.page), f.values);
      if (!changed.length) redirect(303, toPage(event.params.id));
      return { screen: 'discard' as const, ...carry(f, r.page.version), what: whatChanged(changed) };
    });
  },
  // "Keep editing": back to the words, as they were
  keep: async (event) => {
    if (!isPageId(event.params.id)) error(404, { message: 'failed' });
    const f = readForm(await event.request.formData());
    if (!event.locals.session) return signedOut(f);
    return { screen: 'none' as const, ...carry(f, 0) };
  },
  // the confirmation: the page as it is; the draft goes with the browser's own script (or was never kept, with none)
  confirmDiscard: async (event) => {
    if (!isPageId(event.params.id)) error(404, { message: 'failed' });
    const f = readForm(await event.request.formData());
    if (!event.locals.session) return signedOut(f);
    redirect(303, toPage(event.params.id));
  },
  // "Put both in the page": the saved passage and the person's own, in the editor, from the version that is there now. It does not save.
  // (Only the page's words are put together; the title, one line and source stay as the person wrote them.)
  both: async (event) => {
    if (!isPageId(event.params.id)) error(404, { message: 'failed' });
    const f = readForm(await event.request.formData());
    return withPage(event, f, (r) => ({ screen: 'merged' as const, values: mergeBoth(f.values, valuesOf(r.page)), baseVersion: r.page.version, startedAt: f.startedAt ?? now(), hadReview: f.hadReview }));
  },
};
