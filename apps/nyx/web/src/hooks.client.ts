import type { HandleClientError } from '@sveltejs/kit/hooks';
import { isNetworkFailure } from '#lib/network.ts';
import { UNREACHABLE } from '#lib/ui.svelte.ts';

// A move inside the app that fails because the network is gone (the browser's fetch throws) is not "something went wrong":
// it says what the server says when the core cannot be reached, inside the shell (see routes/+error.svelte). Nothing else is shown of the error.

export const handleError: HandleClientError = ({ error }) => {
  if (isNetworkFailure(error)) return { message: UNREACHABLE };
  console.error(error);
  return { message: 'failed' };
};
