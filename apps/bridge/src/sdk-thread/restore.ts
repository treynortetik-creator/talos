// The SDK thread runner's restore (runner.ts `restore`): what one saved entry becomes when the bridge starts, and what a restore that threw
// leaves. Kept apart so the runner stays within its size budget; it reaches the runner only through `RestoreHost`.

import type { WorkerEntryT, WorkerThread } from '@talos-app/protocol'
import { BRIDGE_VERSION } from '../version.ts'
import { markSaved } from './conversation-gone.ts'
import { type GroupBounds, stopGroup } from './group.ts'
import { handedOver, owesStart } from './held-start.ts'
import { lostWork, wakesForWork, wakeWaitMs } from './lost-work.ts'
import type { SdkThreadPort, StoredSdk } from './port.ts'
import { type Rec, restoreRec } from './rec.ts'
import { askInstead, cutLook, cutTurn, goesOn } from './rerun.ts'
import { isoOf, type NotifyResult } from './runner-util.ts'
import * as retry from './start-retry.ts'
import { type SdkState, stateFromFile } from './states.ts'

export type RestoreHost = {
  p: SdkThreadPort
  bounds: GroupBounds
  recs: Map<string, Rec>
  detached(): boolean
  thread(id: string): WorkerThread | undefined
  newRec(id: string, entry: WorkerEntryT, state: SdkState, start: string | null): Rec
  go(rec: Rec, to: SdkState): void
  save(rec: Rec): boolean
  /** Is the message this thread owes gone already (folder-debt.ts)? Then nothing is started for it. */
  paid(rec: Rec): boolean
  fail(rec: Rec, code: string, detail: string, cause?: retry.StartFailCause, keepOwed?: boolean): void
  say(thread: string, text: string | null): void
  begin(rec: Rec, thread: WorkerThread): Promise<NotifyResult>
  retryBegin: retry.RetryBegin
}

export async function restoreThread(h: RestoreHost, id: string, s: StoredSdk): Promise<void> {
  const { p } = h
  let stuck = false
  // a child the last bridge left: its group is ended first (by pid and start time), so a resume never runs a second child
  if (s.entry.pane_pid > 0) {
    const old = s.start ? await stopGroup(s.entry.pane_pid, s.start, h.bounds, p.proc) : 'gone'
    stuck = old === 'alive'
    if (!stuck) s = { ...s, entry: { ...s.entry, pane_pid: 0 }, start: null }
  }
  if (h.detached()) return
  const was = stateFromFile(s.entry.state)
  const rec = h.newRec(id, { ...s.entry, runtime: 'sdk' }, stuck ? 'failed' : was, s.start)
  restoreRec(rec, s)
  rec.lostWork = lostWork(s, p.clock.now())
  // before the cut turn is judged: a message put into it goes back, unless the turn had begun to work on it (first-turn.ts).
  // One with that mark is settled even while its old group still runs: the mark is used up below
  const tools = rec.turn?.tools === true
  if ((!stuck || tools) && p.first?.recover(id, rec.entry.cwd, rec.entry.session_id, tools) && rec.turn)
    rec.turn = { ...rec.turn, tools: true }
  // a failure that can clear: tried again from the first wait. A refused start too, once, when Talos was updated since: the new one may allow it
  const updated =
    was === 'failed' && !stuck && s.failedIn !== BRIDGE_VERSION && rec.entry.error?.code === 'start_failed'
  if (rec.retryable || (updated && !rec.startCancelled))
    retry.scheduleStartRetry(p, h.retryBegin, rec, 'ended_starting')
  // run again once if text only; one that had begun to work goes on once, or the owner is asked (rerun.ts)
  const over =
    was === 'running' && cutTurn(rec, p.audit, (line) => h.say(rec.id, line), p.clock.now(), cutLook(rec, p)) === 'over'
  if (stuck) {
    askInstead(rec)
    const still = 'a session this thread had before is still running'
    rec.entry = { ...rec.entry, error: { code: 'start_failed', detail: still, at: isoOf(p.clock.now()) } }
    p.audit('sdk_old_group_alive', { thread: id, pid: String(s.entry.pane_pid) })
    if (was === 'running') h.save(rec) // the cut turn is judged: another restart must not tell the thread twice
    return
  }
  const childGone = was === 'starting' || was === 'running' || was === 'idle' || was === 'stopping'
  if (childGone) {
    // nothing was cut off in a session that waited: it has no reason, and one without a reason is woken for a message too (rewake.ts)
    const midTurn =
      (was === 'running' && !over) ||
      (was !== 'idle' && !over && (!!rec.entry.turn_started_at || goesOn(rec) || rec.rerunNext))
    rec.entry = {
      ...rec.entry,
      stopped_why: midTurn ? 'interrupted' : null,
      parked_at: isoOf(p.clock.now()),
      turn_started_at: null,
    }
    // `starting` has no move to parked of its own (a child that dies while starting is a failed start); one the bridge died with ends through `stopping`
    if (rec.state === 'starting') h.go(rec, 'stopping')
    h.go(rec, 'parked')
  }
  if (handedOver(rec, p)) h.go(rec, 'parked')
  // handed over before the mark was kept: a transcript still on disk is marked now, so that losing it later is told
  const marked = rec.entry.turn_session
  if (markSaved(rec, p).entry.turn_session !== marked) h.save(rec)
  if (rec.lostWork.length > 0) p.audit('sdk_work_lost', { thread: id, count: String(rec.lostWork.length) })
  const wakes = wakesForWork(rec) && rec.state === 'parked'
  const wait = wakes && !owesStart(rec) && !goesOn(rec) ? wakeWaitMs(rec, p.clock.now()) : 0
  if (wait > 0) {
    // woken for lost work less than an hour ago: later, unless a message or the owner comes first
    rec.holdTimer = p.clock.setTimeout(() => {
      rec.holdTimer = null
      const t = h.thread(id)
      if (t && rec.state === 'parked' && p.runtime(id) === 'sdk') void h.begin(rec, t)
    }, wait)
    return
  }
  if (p.runtime(id) !== 'sdk') return
  const owes = owesStart(rec) && !h.paid(rec)
  if (!wakes && !goesOn(rec) && !owes) return
  const thread = h.thread(id)
  if (thread) await h.begin(rec, thread)
  else p.audit('sdk_restore_no_thread', { thread: id })
}

export function restoreFailed(h: RestoreHost, id: string, saved: StoredSdk, error: unknown): void {
  h.p.audit('sdk_restore_failed', { thread: id, error: String(error) })
  if (h.detached()) return
  let rec = h.recs.get(id)
  if (!rec) {
    rec = h.newRec(id, { ...saved.entry, runtime: 'sdk' }, 'starting', saved.start)
    restoreRec(rec, saved)
  }
  if (rec.state === 'off' || rec.state === 'parked') h.go(rec, 'starting')
  h.fail(rec, 'start_failed', error instanceof Error ? error.message : String(error), undefined, true)
}
