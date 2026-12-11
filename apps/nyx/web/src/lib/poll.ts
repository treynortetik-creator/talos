// Asking our own server for the set-up answer about every 3 seconds, while the tab is shown. One ask at a time; a 401, 403 or 404 ends it for good; a failing core is asked less and less often (3 s, then 6, 12 ... up to 60).
// (Written apart from the screens so it can be tested with a clock that is ours.)

/** The time between an answer and the next ask. */
export const POLL_MS = 3000;

/** The longest wait between asks while the answer keeps failing: 3, 6, 12, 24, 48, then 60 seconds. One good answer goes back to 3. */
export const POLL_MAX_MS = 60_000;

/** An ask not answered by then is given up: said as unreachable, and the asking goes on. */
export const POLL_TIMEOUT_MS = 10_000;

export type PollProblem = 'unreachable' | 'failed';

export interface PollOptions<T> {
  /** `signal` is aborted when the ask is given up (or stopped). */
  load: (signal: AbortSignal) => Promise<Pick<Response, 'status' | 'ok' | 'json'>>;
  onStatus: (status: T) => void;
  onProblem: (problem: PollProblem | null) => void;
  /** The person is signed out (401), or has no access any more (403): the asking has stopped. */
  onSignedOut: () => void;
  /** The core has no such answer (404: set-up is not ready on this server): the asking has stopped, with nothing said as a problem. */
  onNotFound: () => void;
  visible: () => boolean;
  /** Subscribes to the tab being shown again; returns what undoes it. */
  onVisible: (callback: () => void) => () => void;
}

/** Starts asking. Returns what stops it: no more asks, nothing said of an answer still on its way. */
export function startPolling<T>(o: PollOptions<T>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let asking = false;
  let problem: PollProblem | null = null;
  let failures = 0;
  let current: AbortController | undefined;

  const say = (p: PollProblem | null): void => {
    if (p === problem) return;
    problem = p;
    o.onProblem(p);
  };
  const later = (): void => {
    if (!stopped) timer = setTimeout(ask, Math.min(POLL_MS * 2 ** Math.max(0, failures - 1), POLL_MAX_MS));
  };

  async function ask(): Promise<void> {
    timer = undefined;
    if (stopped || asking) return;
    // A hidden tab does not ask: the tab being shown again asks at once.
    if (!o.visible()) return;
    asking = true;
    const give = new AbortController();
    current = give;
    const cut = setTimeout(() => give.abort(), POLL_TIMEOUT_MS);
    let next: PollProblem | null = null;
    let status: T | undefined;
    try {
      const res = await Promise.race([
        o.load(give.signal),
        new Promise<never>((_, no) => give.signal.addEventListener('abort', () => no(new Error('no answer')), { once: true })),
      ]);
      if (stopped) return;
      if (res.status === 401 || res.status === 403) {
        stopped = true;
        unsubscribe();
        o.onSignedOut();
        return;
      }
      if (res.status === 404) {
        stopped = true;
        unsubscribe();
        o.onNotFound();
        return;
      }
      if (!res.ok) next = res.status === 503 ? 'unreachable' : 'failed';
      else {
        const body: unknown = await res.json();
        const has = body !== null && typeof body === 'object' && 'status' in body && (body as { status: unknown }).status != null;
        if (has) status = (body as { status: T }).status;
        else next = 'failed';
      }
    } catch (e) {
      next = e instanceof SyntaxError ? 'failed' : 'unreachable';
    } finally {
      clearTimeout(cut);
      asking = false;
    }
    if (stopped) return;
    failures = next === null ? 0 : failures + 1;
    say(next);
    if (next === null && status !== undefined) o.onStatus(status);
    later();
  }

  const unsubscribe = o.onVisible(() => {
    if (stopped || asking || !o.visible()) return;
    clearTimeout(timer);
    void ask();
  });
  later();
  return () => {
    stopped = true;
    clearTimeout(timer);
    current?.abort();
    unsubscribe();
  };
}
