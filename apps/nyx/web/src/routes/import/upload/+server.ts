import type { RequestHandler } from './$types';
import { answerUpload, forwardUpload, refuseUnsigned, wantsJson } from '#lib/server/import-upload.ts';
import { coreTarget } from '#lib/server/load.ts';

// The browser's folder or zip goes through here, as a stream, to the core. (The edge allows 200 MB on exactly this path, and the web app's BODY_SIZE_LIMIT
// must too: see web/README.md.) Nothing is read, kept or logged here; the Origin was already checked by the hook and the core checks it again.
export const POST: RequestHandler = async ({ request, locals }) => {
  const json = wantsJson(request);
  if (!locals.session) return refuseUnsigned(request, json);
  return answerUpload(await forwardUpload(request, coreTarget(locals.session)), json);
};
