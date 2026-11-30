// For the module's own tests only (test/worker-lifecycle/): wait until the heartbeat pass in flight is over, and look at a session the
// published snapshot does not show. Not part of the interface; nothing outside tests imports this file (a scan test says so).
import type { WorkerStateT } from '@talos-app/protocol'
import type { WorkerLifecycle } from './interface.ts'
import { insideOf } from './registry.ts'
import type { WorkerRuntime } from './worker-types.ts'

/** The pass in flight (a timer fired by the clock) is over. */
export const passDone = (l: WorkerLifecycle): Promise<void> => insideOf(l).idle()

/** Every notice posted so far has been answered. */
export const noticesSettled = (l: WorkerLifecycle): Promise<void> => insideOf(l).engine.notices.settled()

/** One session's state as the engine has it now ('off' when it has none). */
export const stateOf = (l: WorkerLifecycle, thread: string): WorkerStateT => insideOf(l).engine.state(thread)

/** One session's runtime, for the few things no snapshot shows (a dialog's declined flags, the idle body). */
export const inspect = (l: WorkerLifecycle, thread: string): WorkerRuntime | undefined =>
  insideOf(l).engine.workers.get(thread)

/** The engine itself, for a test that must drive a pass at a time of its own choosing. */
export const engineOf = (l: WorkerLifecycle) => insideOf(l).engine
