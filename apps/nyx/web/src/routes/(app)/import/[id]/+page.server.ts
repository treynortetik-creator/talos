import { loadRun, runActions } from '#lib/server/import-load.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = (event) => loadRun(event);
export const actions: Actions = { commit: runActions.commit, cancel: runActions.cancel, release: runActions.release, undo: runActions.undo };
