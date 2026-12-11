import { historyActions, loadHistory } from '#lib/server/history-load.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadHistory(event);
export const actions: Actions = historyActions;
