import { loadExplore } from '#lib/server/explore-load.ts';
import type { PageServerLoad } from './$types';

// The tree is asked for here, on the server, never from the browser: the session cookie does not leave it. It works with scripts off.
export const load: PageServerLoad = (event) => loadExplore(event);
