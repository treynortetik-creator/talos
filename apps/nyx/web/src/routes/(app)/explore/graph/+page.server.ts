import { loadGraph } from '#lib/server/graph-load.ts';
import type { PageServerLoad } from './$types';

// The graph is asked for here, on the server, never from the browser: the session cookie does not leave it. The page is made from what this reads, so it works with scripts off.
export const load: PageServerLoad = (event) => loadGraph(event);
