import { loadList } from '#lib/server/places-load.ts';
import type { PageServerLoad } from './$types';

// Company is asked for here, on the server, never from the browser: the session cookie does not leave it.
export const load: PageServerLoad = (event) => loadList(event, 'company');
