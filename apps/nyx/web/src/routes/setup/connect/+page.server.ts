import { loadSetupStatus } from '#lib/server/setup-load.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => ({ status: await loadSetupStatus(event) });
