// How the forms of the suggest and review screens send (the new page's form does the same by hand). One send is made from one press: a second press while the
// first is on its way does nothing, and the buttons say so. The browser losing the answer is "may have been sent": the server may have acted on it, so a send is
// offered again only when the server answered and said nothing was sent. The words go from the device only when the server redirected to where a send ends up.
import { tick } from 'svelte';
import type { SubmitFunction } from '$app/forms';
import { isNetworkFailure } from '#lib/network.ts';
import { UNREACHABLE } from '#lib/ui.svelte.ts';

type Data = Record<string, unknown> | undefined;

export interface SenderOptions {
  /** Where a redirect that means "sent" goes (a path). */
  sent: (path: string) => boolean;
  /** The words are sent: clear the draft. */
  onSent: () => void;
  /** The server answered and said no: the words it kept. */
  onFailure?: (data: Data) => void;
  /** The screen is made again from the core after an answer that said no (what it shows can have changed): only where the answer does not carry it. */
  refresh?: boolean;
  /** After an answer is drawn: where the focus goes. */
  focus: (data: Data) => Promise<void> | void;
}

export function createSender(o: SenderOptions) {
  let busy = $state(false);
  let last = $state<string | null>(null);
  let netFailed = $state(false);
  const submit: SubmitFunction = ({ action, cancel }) => {
    if (busy) return cancel();
    busy = true;
    netFailed = false;
    last = action.search.slice(2);
    return async ({ result, update }) => {
      if (result.type !== 'redirect') busy = false;
      if (result.type === 'error' && (isNetworkFailure(result.error) || (result.error as { message?: string } | undefined)?.message === UNREACHABLE)) {
        netFailed = true;
        await tick();
        document.getElementById('unsure-h')?.focus();
        return;
      }
      if (result.type === 'redirect' && o.sent(new URL(result.location, location.href).pathname.replace(/\/$/, ''))) o.onSent();
      else if (result.type === 'failure') o.onFailure?.(result.data as Data);
      const target = result.type === 'redirect' ? new URL(result.location, location.href).pathname : null;
      await update({ reset: false, invalidateAll: o.refresh === true && result.type === 'failure' });
      // A redirect to the screen the person is still on (History's "is back") leaves this form in place: it is ready for the next press. A person who is somewhere else
      // (they moved on, or the redirect is going elsewhere) has no form to ready, and a press that is on its way is not let through twice.
      if (target !== null && location.pathname === target) busy = false;
      if (result.type === 'failure' || result.type === 'success') await o.focus(result.data as Data);
    };
  };
  return {
    submit,
    get busy() { return busy; },
    get last() { return last; },
    get netFailed() { return netFailed; },
  };
}

/** Moves the focus to what says what happened, once it is drawn. */
export async function focusId(id: string | null): Promise<void> {
  await tick();
  if (id) document.getElementById(id)?.focus();
}
