import { checked, coreFor, failWith, requireSession } from '#lib/server/load.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parseMe } from '#lib/server/validate.ts';
import type { LayoutServerLoad } from './$types';

// Set-up pages have no shell (no side list, no tabs, no names). The shell is asked for only to know the person's zone, which every time on these
// screens is shown in, and to know they are signed in: signed out (401) or no access (403) is the one line, with nothing of the person.
export const load: LayoutServerLoad = async (event) => {
  const core = coreFor(requireSession(event));
  try {
    const raw = await core.get(PATHS.me);
    return { zone: checked(() => parseMe(raw)).zone };
  } catch (e) {
    failWith(e, { ...event, shell: true });
  }
};
