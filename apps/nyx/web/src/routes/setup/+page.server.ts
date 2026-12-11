import { redirect } from '@sveltejs/kit';
import { stepFor } from '#lib/setup.ts';
import { loadSetupStatus } from '#lib/server/setup-load.ts';
import type { PageServerLoad } from './$types';

// `/setup` is no screen: it goes to the step the core says the person is on.
export const load: PageServerLoad = async (event) => redirect(303, stepFor(await loadSetupStatus(event)));
