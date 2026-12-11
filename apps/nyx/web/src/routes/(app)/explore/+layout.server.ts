import { GRAPH_ON } from '#lib/server/flags.ts';
import { exploreAllowed } from '#lib/server/explore-load.ts';
import type { LayoutServerLoad } from './$types';

// With NYX_GRAPH=off there is no Explore: both addresses are the shell's 404. The shell is awaited first, so a signed-out person is still sent to sign in.
export const load: LayoutServerLoad = async ({ parent }) => {
  await parent();
  exploreAllowed(GRAPH_ON);
};
