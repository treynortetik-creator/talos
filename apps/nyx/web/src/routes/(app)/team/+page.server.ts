import { loadList } from '#lib/server/places-load.ts';
import type { PageServerLoad } from './$types';

// My team is asked for here, on the server, never from the browser: the session cookie does not leave it.
export const load: PageServerLoad = (event) => loadList(event, 'team');
