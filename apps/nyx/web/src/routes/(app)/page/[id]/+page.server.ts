import { error, fail, redirect } from '@sveltejs/kit';
import { FLASH_NAME, flashDeleted, readFlash } from '#lib/flash.ts';
import { isPageId } from '#lib/links.ts';
import { CoreError } from '#lib/server/core.ts';
import { coreFor, failWith, requireSession } from '#lib/server/load.ts';
import { getPage } from '#lib/server/page-load.ts';
import { deletePage } from '#lib/server/pagewrite.ts';
import { pageView } from '#lib/pageview.ts';
import { W } from '#lib/words.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const { params, locals, parent, cookies } = event;
  // A page that does not exist and a page you may not see both answer 404, in the same words.
  if (!isPageId(params.id)) error(404, { message: 'failed' });
  const { shell } = await parent();
  const r = await getPage(locals, params.id);
  if (!r.ok) failWith(r.error, event);
  // the view is made here once as well, so a page that cannot be drawn is a 500 of ours and not a half-drawn page
  try {
    pageView(r.page, shell.zone, false, shell.team !== '');
  } catch {
    error(500, { message: 'failed' });
  }
  // "Saved at [time]" is said only when the save that led here left the note (a cookie, taken back here): never because of an address someone was sent
  const flash = readFlash(cookies.get(FLASH_NAME));
  if (flash) cookies.delete(FLASH_NAME, { path: '/' });
  return { page: r.page, justSaved: flash?.kind === 'saved' && flash.id === params.id, justRestored: flash?.kind === 'restored' && flash.id === params.id };
};

export const actions: Actions = {
  // "Delete this page": asks first
  askDelete: (event) => {
    if (!isPageId(event.params.id)) error(404, { message: 'failed' });
    requireSession(event);
    return { screen: 'confirmDelete' as const };
  },
  // the confirm: the page is deleted with the version the person was looking at
  delete: async (event) => {
    const { params, request, cookies } = event;
    if (!isPageId(params.id)) error(404, { message: 'failed' });
    const session = requireSession(event);
    const raw = (await request.formData()).get('base_version');
    // a whole number of up to 9 digits, as written: a missing one is never read as 0
    if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) error(400, { message: 'failed' });
    const version = Number(raw);
    let result;
    try {
      result = await deletePage(coreFor(session), params.id, version, request.headers.get('origin'));
    } catch (e) {
      if (e instanceof CoreError) failWith(e, event);
      throw e;
    }
    switch (result.kind) {
      case 'deleted':
        cookies.set(FLASH_NAME, flashDeleted(params.id), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 120 });
        redirect(303, '/');
      case 'gone':
        error(404, { message: 'failed' });
      case 'conflict':
        return fail(409, { screen: 'deleteConflict' as const, who: result.page.updatedBy ? (result.page.updatedBy.me ? W.you : result.page.updatedBy.name) : null, at: result.page.updatedAt });
      case 'refused':
        return fail(403, { screen: 'deleteRefused' as const });
      default:
        return fail(503, { screen: 'deleteFailed' as const });
    }
  },
};
