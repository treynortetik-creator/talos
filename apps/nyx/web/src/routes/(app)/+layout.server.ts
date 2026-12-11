import { DRAFT_SECRET } from '#lib/server/draft-secret.ts';
import { deviceKey as makeDeviceKey } from '#lib/server/devicekey.ts';
import { isPageId } from '#lib/links.ts';
import { CoreError, statusFor } from '#lib/server/core.ts';
import { GRAPH_ON, HISTORY_ON, REVIEWS_ON } from '#lib/server/flags.ts';
import { checked, coreFor, failWith, requireSession, signedOut } from '#lib/server/load.ts';
import { getPage } from '#lib/server/page-load.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parseMe } from '#lib/server/validate.ts';
import type { LayoutServerLoad } from './$types';

// Only a signed-out answer (the core's 401, or its 403 on /api/me for a person who has been turned off) is decided here, for the whole page: a page request is
// sent to /sign-in and a move inside the app is answered 401 (which leaves by a full page load), so nothing of the person stays on screen.
// Anything else that goes wrong with a page (404, 500, 503) stays inside the shell, with its navigation: the page's own load turns it into its status.
// The shell is awaited first: it is how we know the person is signed in. Mine is slower and streams from its own load, after this, so the shell shows at once.
// (The status of an answer must be known before its first byte, so nothing can be sent while the shell is still being asked for.)
export const load = async (event: Parameters<LayoutServerLoad>[0]) => {
  const { params, route, locals } = event;
  const core = coreFor(requireSession(event));
  let shell;
  try {
    const raw = await core.get(PATHS.me);
    shell = checked(() => parseMe(raw));
  } catch (e) {
    failWith(e, { ...event, shell: true });
  }

  if ((route.id === '/(app)/page/[id]' || route.id === '/(app)/page/[id]/edit') && isPageId(params.id ?? '')) {
    const r = await getPage(locals, params.id ?? '');
    if (!r.ok && r.error instanceof CoreError && statusFor(r.error) === 401) signedOut(event); // (a page you may not see is a 404, below)
  }
  // The browser is never sent the person's id. It is sent a short key made from it with a secret only this server has (an HMAC: the id cannot be read back out
  // of it), which is all a draft kept on the device needs to belong to one person and not to whoever signs in there next.
  const formKey = makeDeviceKey(DRAFT_SECRET, shell.person.id);
  const deviceKey = process.env.NYX_ORG_ID ? '' : formKey;
  return { shell: { ...shell, person: { name: shell.person.name, first: shell.person.first } }, deviceKey, formKey, reviewsOn: REVIEWS_ON, historyOn: HISTORY_ON, graphOn: GRAPH_ON };
};
