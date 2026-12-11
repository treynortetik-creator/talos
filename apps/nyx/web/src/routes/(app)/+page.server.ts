import { fail, redirect } from '@sveltejs/kit';
import { FLASH_NAME, flashRestored, readFlash } from '#lib/flash.ts';
import { isPageId } from '#lib/links.ts';
import { CoreError } from '#lib/server/core.ts';
import { mineView } from '#lib/mine.ts';
import { checked, coreFor, failWith, requireSession } from '#lib/server/load.ts';
import { restorePage } from '#lib/server/pagewrite.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parseStart } from '#lib/server/validate.ts';
import type { Mine } from '#lib/server/types.ts';
import type { Actions, PageServerLoad } from './$types';

export type MineAnswer = { ok: true; mine: Mine } | { ok: false; kind: 'signed_out' | 'unreachable' | 'failed' };

// Reading Mine only reads: one GET, nothing that opens or marks a brief. The answer streams, so the shell and the title are there at once.
export const load: PageServerLoad = (event) => {
  const { parent, cookies } = event;
  // a page of mine was just deleted: the note is said once (the cookie is taken back)
  // (the note carries the id of the deleted page, for [Bring it back]: only when the server's own cookie had a page id)
  const flash = readFlash(cookies.get(FLASH_NAME));
  const deleted = flash?.kind === 'deleted';
  if (deleted) cookies.delete(FLASH_NAME, { path: '/' });
  const core = coreFor(requireSession(event)); // no session: stop here, before anything reaches the core
  const mine: Promise<MineAnswer> = Promise.all([core.get(PATHS.start), parent()])
    .then(([raw, { shell }]) => {
      const parsed = checked(() => parseStart(raw));
      // made here too, as the screen will make it: a Mine that cannot be drawn is a failed Mine
      if (parsed.setUp) {
        mineView(parsed, shell.zone);
        mineView(parsed, shell.zone, { dated: true });
      }
      return { ok: true as const, mine: parsed };
    })
    .catch((e: unknown) => {
      const kind = e instanceof CoreError && (e.kind === 'signed_out' || e.kind === 'not_allowed') ? ('signed_out' as const) : e instanceof CoreError && e.kind === 'unreachable' ? ('unreachable' as const) : ('failed' as const);
      return { ok: false as const, kind };
    });
  return { mine, deleted, deletedId: flash?.kind === 'deleted' ? flash.id : null };
};

export const actions: Actions = {
  // [Bring it back] on the note after a delete. The id is the one the note carried (a hidden field), and it must be a page id.
  restore: async (event) => {
    const { request, cookies } = event;
    const session = requireSession(event);
    const id = (await request.formData()).get('id');
    if (typeof id !== 'string' || !isPageId(id)) return fail(400, { screen: 'restoreGone' as const });
    let result;
    try {
      result = await restorePage(coreFor(session), id, request.headers.get('origin'));
    } catch (e) {
      if (e instanceof CoreError) failWith(e, event); // signed out is the usual sign-in redirect
      throw e;
    }
    switch (result.kind) {
      case 'restored':
      case 'already': // a 409 not_deleted: it is back already
        cookies.set(FLASH_NAME, flashRestored(id), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 120 });
        redirect(303, `/page/${id}`);
      case 'gone':
        return fail(404, { screen: 'restoreGone' as const });
      default:
        // The id comes back so the button can be pressed again: a restore is safe to repeat (a second one answers 409, which is "already back").
        return fail(503, { screen: 'restoreFailed' as const, id });
    }
  },
};
