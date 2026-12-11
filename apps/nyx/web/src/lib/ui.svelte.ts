import { signInHref } from './returnto.ts';
import type { PublicShell } from './server/types.ts';

// What only the browser knows.
// `shell` is the last shell this tab was given, so a move that fails for lack of a network can still be shown inside it.
// `status` is the one permanent live region's words: what is being waited for, what has arrived, or what went wrong.
// `historyOn` is the History switch as the server last said it (the only screen whose address may be a return_to only while it is on).
// `waiting` counts the loading lines on the screen: the words stay said while any of them is, and are taken back with the last one (never left behind).
export const ui = $state<{ shell: PublicShell | null; signedOut: boolean; status: string; waiting: number; historyOn: boolean }>({ shell: null, signedOut: false, status: '', waiting: 0, historyOn: false });

/** The message of an error that is only "the network is gone" (set in hooks.client.ts). */
export const UNREACHABLE = 'unreachable';

/**
 * The person has been found signed out (or turned off) after a page of theirs began. A whole new page, /sign-in, replaces this one, so nothing of them
 * is left on the screen or in the history. It says where they were (return_to) only when that address is on the allowlist.
 */
export function leaveSignedOut(): void {
  location.replace(signInHref(location.pathname, location.search, true, ui.historyOn));
}
