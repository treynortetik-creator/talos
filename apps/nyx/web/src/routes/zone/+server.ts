import type { RequestHandler } from './$types';
import { isZone } from '#lib/dates.ts';
import { CoreError, statusFor } from '#lib/server/core.ts';
import { coreFor } from '#lib/server/load.ts';
import { PATHS } from '#lib/server/paths.ts';

// The browser tells us its own time zone, once, while the person's has never been set. Nothing else can be sent from here:
// the body is exactly { time_zone }, a known zone, and that is all the core is sent. (The Origin was already checked by the hook; it is passed on unchanged for the core to check too.)
const none = (status: number): Response => new Response(null, { status });

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.session) return none(401);
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return none(415);
  const raw = await request.text();
  if (raw.length > 1_000) return none(413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return none(400);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join() !== 'time_zone' || !isZone((body as { time_zone: unknown }).time_zone)) return none(422);
  try {
    await coreFor(locals.session).send('PUT', PATHS.settings, { time_zone: (body as { time_zone: string }).time_zone }, request.headers.get('origin'));
  } catch (e) {
    return none(e instanceof CoreError && e.kind === 'invalid' ? 422 : statusFor(e) === 404 ? 403 : statusFor(e));
  }
  return none(204);
};
