import { error } from '@sveltejs/kit';
import { isDay } from '#lib/dates.ts';
import { CoreError } from '#lib/server/core.ts';
import { pastBriefView } from '#lib/mine.ts';
import { checked, coreFor, failWith, requireSession } from '#lib/server/load.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parseApiBrief, parseBriefDay } from '#lib/server/validate.ts';
import type { ApiBrief } from '#lib/server/types.ts';
import type { PageServerLoad } from './$types';

// An earlier brief, by its day ("Read Monday's brief"). The day's list is read first (it marks nothing); the brief itself is read by id only now,
// because the person opened it: reading it marks it as opened. A day with no brief, and a brief that is for another day than the one asked for,
// are both 404: a brief is never shown under a date that is not its own.
// A core with no brief routes at all (it answers 404 to either address) is another thing: `brief: null`, and the page says "not ready on this server".
export const load: PageServerLoad = async (event) => {
  const { params, parent } = event;
  if (!isDay(params.date)) error(404, { message: 'failed' });
  const { shell } = await parent();
  const core = coreFor(requireSession(event));
  let brief: ApiBrief | null = null;
  try {
    const list = await core.get(PATHS.briefsOn(params.date));
    const found = checked(() => parseBriefDay(list));
    if (found && found.date === params.date) {
      const raw = await core.get(PATHS.brief(found.id));
      brief = checked(() => parseApiBrief(raw));
    }
  } catch (e) {
    if (e instanceof CoreError && e.kind === 'not_found') return { brief: null };
    failWith(e, { ...event, shell: true }); // (a 403 is access turned off: signed out)
  }
  if (!brief || brief.date !== params.date) error(404, { message: 'failed' });
  // the view is made here once as well, so a brief that cannot be drawn is a 500 of ours and not a half-drawn page
  try {
    pastBriefView(brief, shell.zone);
  } catch {
    error(500, { message: 'failed' });
  }
  return { brief };
};
