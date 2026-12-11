import { fail, redirect } from '@sveltejs/kit';
import { isPageId } from '#lib/links.ts';
import { canStart, readCursor, readFrom, readPlace, readQuery, searchHref, searchView, startErrorWords } from '#lib/search.ts';
import { CoreError } from '#lib/server/core.ts';
import { checked, coreFor, failWith, requireSession, signedOut } from '#lib/server/load.ts';
import { createPage } from '#lib/server/pagewrite.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parseSearch, searchFieldError } from '#lib/server/validate-search.ts';
import type { Actions, PageServerLoad } from './$types';

// Search is asked for here, on the server, never from the browser: the session cookie does not leave it. With no words there is nothing to ask for.
// Words of more than 200 characters are refused here, as the core would refuse them, so no request is made for them.
export const load: PageServerLoad = async (event) => {
  const session = requireSession(event);
  const params = event.url.searchParams;
  const { q, state } = readQuery(params.get('q'));
  const place = readPlace(params.get('place'));
  if (state === 'none') return { q, place, screen: 'idle' as const };
  if (state === 'long') return { q, place, screen: 'invalid' as const, fieldError: 'too_long' as const };
  const cursor = readCursor(params.get('cursor'));
  let result;
  try {
    const raw = await coreFor(session).get(PATHS.search(q, place, cursor));
    result = checked(() => parseSearch(raw));
  } catch (e) {
    // a cursor the core refuses (out of date, or for other words) is the first page of the same search
    if (cursor && e instanceof CoreError && e.kind === 'bad_request') redirect(303, searchHref(q, place));
    // the core's own 422 on the words: the field says so, and the person can change them
    if (e instanceof CoreError && e.kind === 'invalid') return { q, place, screen: 'invalid' as const, fieldError: searchFieldError(e.body) };
    failWith(e, event);
  }
  // a page after the first with nothing on it (the list got shorter) is the first page too
  if (cursor && result.items.length === 0) redirect(303, searchHref(q, place));
  return { q, place, screen: 'results' as const, view: searchView(result, q, place, cursor ? readFrom(params.get('from')) : 0) };
};

export const actions: Actions = {
  // "Start a page in Mine": a page of mine whose title is the words searched for, and then the editor, to write it.
  start: async (event) => {
    const session = requireSession(event);
    const fd = await event.request.formData();
    const raw = fd.get('q');
    const { q, state } = readQuery(typeof raw === 'string' ? raw : null);
    if (state !== 'ok') return fail(422, { screen: 'startInvalid' as const, message: startErrorWords({ title: state === 'long' ? 'too_long' : 'required' }) });
    // words that cannot be a title (over 200 units, or a line break) are not sent: the core would refuse them
    if (!canStart(q)) return fail(422, { screen: 'startInvalid' as const, message: startErrorWords({ title: q.length > 200 ? 'too_long' : 'bad_format' }) });
    let result;
    try {
      result = await createPage(coreFor(session), q, event.request.headers.get('origin'));
    } catch (e) {
      if (e instanceof CoreError && e.kind === 'signed_out') signedOut(event);
      throw e;
    }
    switch (result.kind) {
      case 'created':
        // an answer that could not be read still made the page: it is on Mine, and not made a second time
        redirect(303, result.id !== null && isPageId(result.id) ? `/page/${result.id}/edit` : '/');
      case 'invalid':
        return fail(422, { screen: 'startInvalid' as const, message: startErrorWords(result.errors) });
      case 'refused':
        return fail(403, { screen: 'startFailed' as const });
      default:
        return fail(503, { screen: 'startFailed' as const });
    }
  },
};
