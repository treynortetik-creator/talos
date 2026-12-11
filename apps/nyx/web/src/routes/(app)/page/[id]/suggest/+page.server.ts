import { loadSuggest, suggestActions } from '#lib/server/suggest-load.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadSuggest(event);
export const actions: Actions = suggestActions;
