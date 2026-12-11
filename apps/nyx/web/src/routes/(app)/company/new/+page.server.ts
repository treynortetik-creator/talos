import { loadNew, newActions } from '#lib/server/newpage-load.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadNew(event, 'company');
export const actions: Actions = newActions('company');
