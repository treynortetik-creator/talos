// The key a session's own records are kept under: `main` for the main session, the thread id for a thread's own session. An owner
// may name a thread "Main", and the app then makes its id `main` too, so that one thread gets a key no thread id can take (`~` is not
// allowed in one). Main keeps the bare word: what is already on disk, and an older kit hook, mean the main session by it.
// The kit's hooks hold the same rule: `thread_lane` in kit/hooks/_talos_common.py.

export const MAIN_LANE = 'main'
const THREAD_NAMED_MAIN = 'main~thread'

/** The key of the session of thread `id`. Never MAIN_LANE. */
export const threadLane = (id: string): string => (id === MAIN_LANE ? THREAD_NAMED_MAIN : id)

/** The thread whose session `lane` is, or null for the main session. */
export const threadOfLane = (lane: string): string | null =>
  lane === MAIN_LANE ? null : lane === THREAD_NAMED_MAIN ? MAIN_LANE : lane
