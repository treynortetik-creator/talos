// The message a start left owed because the thread's folder was not there (folder-gone.ts): when it gets a start without a new message,
// and when it is owed no more.
import type { WorkerThread } from '@talos-app/protocol'
import { goneFolder } from './folder-gone.ts'
import { owesStart } from './held-start.ts'
import { wakesForWork } from './lost-work.ts'
import type { SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { goesOn } from './rerun.ts'

/**
 * A message waits on a folder that was not there, and the thread was given another one since: one start for it. That start names the
 * new folder in the entry, so a second look finds nothing changed. A start under way or held is left to itself, and one the owner
 * parked waits for the next ask.
 */
export function folderReplaced(rec: Rec, thread: WorkerThread): boolean {
  const gone = goneFolder(rec.entry)
  return gone !== null && gone !== thread.cwd && owesStart(rec) && !rec.beginning && rec.holdTimer === null
}

/**
 * A message can be owed after the running turn has read it, and one kept over a missing folder can wait for days while Main takes it or
 * the owner drops it: nothing tells the runner. So it is looked up before it is acted on. True: nothing waits any more, and the debt is
 * cleared and saved. When that cannot be told, or the message is just being fetched for a turn (first-turn.ts), it counts as waiting:
 * one turn that finds nothing is better than a message nobody reads.
 */
export function debtPaid(rec: Rec, p: Pick<SdkThreadPort, 'messageWaits'>, save: (rec: Rec) => void): boolean {
  if (!rec.owed || rec.asking || p.messageWaits?.(rec.id) !== false) return false
  rec.owed = false
  rec.rerunNext = false
  save(rec)
  return true
}

/**
 * A restored thread that owes a start (a message, and no park that cancelled the start: held-start.ts) and has no session up: also one
 * whose folder was missing, unless this runner has tried that start already (a failed try moves `gen`), so a folder still missing is
 * tried once. Or a parked one that was not told yet which work a restart ended (lost-work.ts), or that goes on with a cut turn (rerun.ts).
 */
export const owedStart = (rec: Rec): boolean =>
  ((wakesForWork(rec) || goesOn(rec)) && rec.state === 'parked' && rec.holdTimer === null) ||
  (owesStart(rec) &&
    (rec.state === 'off' || rec.state === 'parked' || (rec.gen === 0 && goneFolder(rec.entry) !== null)))
