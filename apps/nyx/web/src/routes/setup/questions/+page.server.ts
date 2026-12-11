import { redirect } from '@sveltejs/kit';
import { backFrom, moveFrom } from '#lib/setup.ts';
import { loadSetupStatus } from '#lib/server/setup-load.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const status = await loadSetupStatus(event);
  // the core's step is earlier than this one: not a screen of unanswered rows, but the step the core says
  const back = backFrom('questions', status);
  if (back) redirect(303, back);
  // six answers already: nothing to wait for here
  const to = moveFrom('questions', status);
  if (to) redirect(303, to);
  return { status };
};
