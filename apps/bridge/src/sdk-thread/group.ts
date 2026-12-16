// Ending an SDK session's child: its process group, by pid AND start time (a recycled pid is never signalled), SIGTERM first and
// SIGKILL after a wait, and the call returns only when the group is gone. `close()` of the SDK's query is never taken for that: it
// ends the stream at once and signals the child later. The signalling rules are the pane host's (supervisor/proc.ts signalOwnGroup):
// never this process's own group, never pid 0 or 1, and a live leader must still be the process that was started.

import { sameStart } from '../proc-identity.ts'
import { groupAlive, type ProcIdentity, signalOwnGroup, systemIdentity } from '../supervisor/proc.ts'
import { type DescendantWatch, descendantWatch } from './descendants.ts'

export type GroupBounds = {
  /** interrupt() gets this long to answer. */
  interruptMs: number
  /** initializationResult() gets this long. */
  initMs: number
  /** After SIGTERM, how long before SIGKILL. */
  termMs: number
  /** After SIGKILL, how long until the group is called stuck. */
  killMs: number
  /** After `close()` of an asked end, how long the child gets to end on its own (its transcript written) before the first signal. */
  graceMs: number
}
export const DEFAULT_BOUNDS: GroupBounds = {
  interruptMs: 5_000,
  initMs: 60_000,
  termMs: 5_000,
  killMs: 10_000,
  graceMs: 3_000,
}

export type GroupDeps = {
  identity?: ProcIdentity
  sleep?: (ms: number) => Promise<void>
  /** Test seam: how a signal is sent. */
  signal?: typeof signalOwnGroup
  /** What the child started is ended here once its group is gone (default: the process's own watch). */
  watch?: DescendantWatch
}

const POLL_MS = 25
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** `ours`: the group is still the one started at `start`. `gone`: nothing is left in it. `foreign`: the pid now belongs to another process (it was recycled). */
export function groupState(pid: number, start: string, id: ProcIdentity = systemIdentity): 'ours' | 'gone' | 'foreign' {
  let leader = false
  try {
    process.kill(pid, 0)
    leader = true
  } catch (e) {
    leader = (e as NodeJS.ErrnoException).code === 'EPERM'
  }
  if (leader) return sameStart(start, id.processStartTime(pid)) && id.processGroup(pid) === pid ? 'ours' : 'foreign'
  return groupAlive(pid) ? 'ours' : 'gone'
}

/**
 * Ends the group led by `pid` (started at `start`) and waits until it is gone. `gone` also when the pid has been recycled: the
 * group this entry meant is no more, and the other process is never touched. `unknown`: the group is gone,
 * but detached descendant cleanup is unconfirmed and will be retried in the background. `alive`: it is still there after SIGKILL and the wait.
 */
export async function stopGroup(
  pid: number,
  start: string,
  b: Pick<GroupBounds, 'termMs' | 'killMs'>,
  d: GroupDeps = {},
  graceMs = 0,
): Promise<'gone' | 'alive' | 'unknown'> {
  const id = d.identity ?? systemIdentity
  const sleep = d.sleep ?? realSleep
  const send = d.signal ?? signalOwnGroup
  const gone = async (ms: number): Promise<boolean> => {
    for (let waited = 0; ; waited += POLL_MS) {
      if (groupState(pid, start, id) !== 'ours') return true
      if (waited >= ms) return false
      await sleep(POLL_MS)
    }
  }
  const watch = d.watch ?? descendantWatch
  // jobs that left the group are found now, while the child still anchors them; once it is gone nothing says whose they were
  const ended = async () => ((await watch.sweep(pid, start)) === 'gone' ? 'gone' : 'unknown')
  if (groupState(pid, start, id) !== 'ours') return ended()
  await watch.refresh(pid, start)
  // an asked end gave the child its stdin EOF (close()): it may end by itself, with its transcript written, before any signal
  if (graceMs > 0 && (await gone(graceMs))) return ended()
  send(id, pid, start, 'SIGTERM')
  if (await gone(b.termMs)) return ended()
  send(id, pid, start, 'SIGKILL')
  return (await gone(b.killMs)) ? ended() : 'alive'
}
