import { json } from '@sveltejs/kit';
import { loadSetupStatus } from '#lib/server/setup-load.ts';
import type { RequestHandler } from './$types';

// The set-up screens ask this address, about every 3 seconds, while the tab is shown: the browser talks only to this site, and this server reads the core.
// Only GET, and only the fields the screens draw (see parseSetupStatus). A signed-out person is 401 before the core is asked (never the redirect to /sign-in: a poll cannot follow it); a failure is our status and our words.
export const GET: RequestHandler = async (event) => json({ status: await loadSetupStatus({ ...event, isDataRequest: true }, { pollAddress: true }) });
