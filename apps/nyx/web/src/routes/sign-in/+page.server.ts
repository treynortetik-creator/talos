import { FLASH_NAME } from '#lib/flash.ts';
import { validReturnTo } from '#lib/returnto.ts';
import { HISTORY_ON, REVIEWS_ON } from '#lib/server/flags.ts';
import { W } from '#lib/words.ts';
import type { PageServerLoad } from './$types';

// Never asks the core (so no loop is possible): it only reads two things out of its own address. `e` is one of four known codes, else ignored;
// return_to is kept only when the allowlist has it. The web app never goes to it: it is only copied into the form and the Google link.
export const load: PageServerLoad = ({ url, cookies }) => {
  // a one-time note left for the next page ("Deleted", with its page id) is never left standing for whoever signs in next on this device
  cookies.delete(FLASH_NAME, { path: '/' });
  const e = url.searchParams.get('e');
  return {
    org: Boolean(process.env.NYX_ORG_ID),
    error: e !== null && Object.hasOwn(W.signIn.errors, e) ? (e as keyof typeof W.signIn.errors) : null,
    returnTo: validReturnTo(url.searchParams.get('return_to'), REVIEWS_ON, HISTORY_ON),
  };
};
