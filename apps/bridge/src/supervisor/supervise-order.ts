// The order `talos-app supervise` starts and quits in, kept apart from the command so a test can hold it (supervise-order.test.ts).
// Two rules, both about the thread-session lifecycle, whose heartbeat runs on its own timer once it exists:
//  - it is created only after the lock is read back once more and Main is attached or started, so no worker pass plans against a
//    Main that is not running yet (its launch environment, its pane pid);
//  - on quit it is stopped right after Main is halted, before Main's queue is waited for, so no worker pass starts a session, types a
//    pointer or parks one while the supervisor is going: the next supervisor adopts what runs.

/** The longest Main's start waits for what is done before it: a stuck disk must not hold it for good. */
const BEFORE_MAIN_WAIT_MS = 10_000
/** How long a quit waits for each part to settle. */
export const QUIT_WAIT_MS = 5_000
/** How long a quit waits for the SDK side: its drain of running turns (sdk-thread/runner.ts DRAIN_MS, 15 s) and a margin. */
export const SDK_QUIT_WAIT_MS = 20_000

const bounded = (p: Promise<unknown>, ms: number): Promise<unknown> =>
  Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))])

/** Lock re-check, then Main, then the lifecycle. Null when the lock was lost (nothing was built, so nothing is left to detach). */
export async function startInOrder<L>(a: {
  holdsLock(): boolean | Promise<boolean>
  lockLost(): void
  /** What must be done before any live text runs (default: nothing). */
  beforeMain?(): Promise<void>
  attachMain(): Promise<void>
  makeLifecycle(): L
}): Promise<{ lifecycle: L } | null> {
  if (!(await a.holdsLock())) {
    a.lockLost()
    return null
  }
  if (a.beforeMain) {
    await bounded(a.beforeMain(), BEFORE_MAIN_WAIT_MS)
    // that took a moment: another supervisor may have taken over meanwhile, and there must never be two Mains
    if (!(await a.holdsLock())) {
      a.lockLost()
      return null
    }
  }
  await a.attachMain()
  return { lifecycle: a.makeLifecycle() }
}

/** Timers off, Main halted, the lifecycle stopped, then Main's queue waited for (bounded), Main let go, the lifecycle waited for (bounded). */
export async function quitInOrder(a: {
  stopTimers(): void
  mainHalt(): void
  mainIdle(): Promise<unknown>
  mainDetach(): void
  /** Null when the lifecycle was never created (a quit during Main's start). */
  lifecycleDetach: (() => Promise<void>) | null
  /** The SDK runner's own stop (it lets running turns end first), started with the lifecycle's detach and waited for `sdkWaitMs` (default: SDK_QUIT_WAIT_MS). */
  sdkStop?: () => Promise<void>
  sdkWaitMs?: number
  waitMs?: number
}): Promise<void> {
  const ms = a.waitMs ?? QUIT_WAIT_MS
  a.stopTimers()
  a.mainHalt() // a tick already queued does nothing once the lock goes
  const lifecycle = a.lifecycleDetach ? a.lifecycleDetach() : Promise.resolve()
  const sdk = a.sdkStop ? a.sdkStop() : Promise.resolve()
  // the supervisor quits, Main does not: the next supervisor adopts it. What is already queued finishes first (bounded)
  await bounded(a.mainIdle(), ms)
  a.mainDetach()
  // thread sessions run on too: the next supervisor adopts them from workers.json
  await bounded(lifecycle, ms)
  // the SDK side has its own, longer wait: a turn that is running is let end, and nothing else here is held up by it
  await bounded(sdk, a.sdkWaitMs ?? SDK_QUIT_WAIT_MS)
}
