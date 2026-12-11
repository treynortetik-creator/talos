// The set-up answer on a screen: what the page was loaded with, then what the poll brings. Call it while a screen is being made (it sets up its own effects).
import { goto } from '$app/navigation';
import { startPolling, type PollProblem } from './poll.ts';
import type { SetupStatus } from './server/types.ts';
import { leaveSignedOut, ui } from './ui.svelte.ts';
import { W } from './words.ts';

export function createSetupPoll(loaded: () => SetupStatus) {
  let polled = $state<SetupStatus | null>(null);
  let problem = $state<PollProblem | null>(null);
  const first = $derived(loaded());
  // a newer load of the page is newer than any answer polled before it
  $effect.pre(() => {
    void first;
    polled = null;
  });
  const status = $derived(polled ?? first);

  const ownWords = (): void => {
    if (ui.status === W.unreachable || ui.status === W.wentWrong) ui.status = '';
  };
  $effect(() => {
    const stop = startPolling<SetupStatus>({
      load: (signal) => fetch('/setup/status', { headers: { accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin', signal }),
      onStatus: (s) => (polled = s),
      onProblem: (p) => {
        problem = p;
        if (p) ui.status = p === 'unreachable' ? W.unreachable : W.wentWrong;
        else ownWords();
      },
      // 401 or 403: a whole new page, /sign-in, replaces this one (the one existing way out)
      onSignedOut: leaveSignedOut,
      // 404: this server has no set-up answer yet, so there is nothing to wait for: the one plain screen says so
      onNotFound: () => void goto('/setup/not-ready', { replaceState: true }),
      visible: () => document.visibilityState === 'visible',
      onVisible: (cb) => {
        document.addEventListener('visibilitychange', cb);
        return () => document.removeEventListener('visibilitychange', cb);
      },
    });
    // the poll's own words do not follow the person to the next set-up page
    return () => {
      stop();
      ownWords();
    };
  });

  return {
    get status() {
      return status;
    },
    get problem() {
      return problem;
    },
  };
}
