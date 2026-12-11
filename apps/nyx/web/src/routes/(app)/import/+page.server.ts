import { chooseActions, loadChoose } from '#lib/server/import-load.ts';
import type { Actions, PageServerLoad } from './$types';

// Every call to the core is made here, on the server; the session cookie does not leave it. (The upload itself goes through POST /import/upload.)
export const load: PageServerLoad = (event) => loadChoose(event);
export const actions: Actions = { cancel: chooseActions.cancel };
