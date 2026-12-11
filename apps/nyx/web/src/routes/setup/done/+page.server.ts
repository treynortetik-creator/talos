import { redirect } from '@sveltejs/kit';
import { backFrom, savedReady } from '#lib/setup.ts';
import { NOT_READY, loadSetupStatus } from '#lib/server/setup-load.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const status = await loadSetupStatus(event);
  // not saved yet: the Saved screen would say something that is not true, so the person goes to the step the core says
  const back = backFrom('done', status);
  if (back) redirect(303, back);
  // saved, but the core did not say when or write any pages (a core that is not finished): never a Saved screen of nothing
  if (!savedReady(status)) redirect(303, NOT_READY);
  return { status };
};
