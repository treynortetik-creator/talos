import { loadSuggestion, suggestionActions } from '#lib/server/suggestion-load.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadSuggestion(event);
export const actions: Actions = suggestionActions;
