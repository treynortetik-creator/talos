import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

// An address that is nothing here: a signed-in person gets the 404 line inside the shell, with its navigation (the status stays 404).
// The shell is awaited first, so a signed-out person is sent to /sign-in (a 303, or a 401 for a move inside the app, which leaves by a full page load), as everywhere else.
export const load: PageServerLoad = async ({ parent }) => {
  await parent();
  error(404, { message: 'failed' });
};
