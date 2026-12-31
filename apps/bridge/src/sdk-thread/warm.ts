// Warming: the owner began to type into a sleeping thread, so its session is resumed before the message is there (`thread.warm`).
// Nothing is put into the session's input, so Claude is asked for nothing. Until something does go in, the owner sees nothing of it:
// the file keeps the thread's entry as it was (parked), no line is posted, and a start that does not come up is simply dropped.
import { DEFAULT_MAX_LIVE, type WorkerEntryT, type WorkerThread } from '@talos-app/protocol'
import type { LaunchTold } from '../worker-lifecycle/index.ts'
import { sayLaunchNotices } from './launch-notices.ts'
import { mcpDroppedLine } from './mcp-stall.ts'
import type { SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { SDK_SLOT_STATES, type SdkState } from './states.ts'

/** A session nothing was sent into is parked after this long (a used one: the thread's own limit, 30 minutes). Each holds 300 to 560 MB. */
export const WARM_IDLE_MS = 5 * 60_000
/** A thread is warmed at most once in this time. */
export const WARM_AGAIN_MS = 10 * 60_000
/** At most this many sessions wait, warmed, for a first message. */
export const WARM_MAX = 2

export type Warm = {
  /** The entry from before the warm start: what the file and the apps keep seeing. */
  entry: WorkerEntryT
  /** What the plan had to tell the owner, said once a message makes the session theirs. */
  told: LaunchTold[]
}

const slots = (recs: Rec[], p: SdkThreadPort): number =>
  recs.filter((r) => SDK_SLOT_STATES.includes(r.state)).length + (p.liveElsewhere?.() ?? 0)

/** May this thread be warmed now? Only a sleeping one with a conversation to resume, that nothing holds, and only into a free slot. */
export function mayWarm(rec: Rec, thread: WorkerThread, all: Iterable<Rec>, p: SdkThreadPort): boolean {
  if (rec.state !== 'parked' || rec.entry.stopped_why === 'crash') return false
  if (rec.owed || rec.beginning || rec.child || rec.holdTimer !== null || rec.resumeTimer !== null) return false
  if (rec.holdSince !== null || rec.switchingUntil !== null) return false
  if (rec.warmedAt !== null && p.clock.now() - rec.warmedAt < WARM_AGAIN_MS) return false
  const recs = [...all]
  const keep = p.keepLive?.() ?? DEFAULT_MAX_LIVE
  if (keep < DEFAULT_MAX_LIVE && slots(recs, p) > keep) return false // one more, for the few minutes it waits
  const max = p.maxLive?.() ?? null
  if (recs.filter((r) => r.warm).length >= WARM_MAX || (max !== null && slots(recs, p) >= max)) return false
  if (p.paneHolds?.(rec.id) || p.messageWaits?.(rec.id) || p.handoff?.peek(rec.id)) return false
  const env = p.loginEnv()
  if (!env || !p.sealOk() || p.startGate?.(thread)) return false
  // a new folder or a lost conversation starts a blank session, which the owner is told about: that waits for the message
  const id = rec.entry.session_id
  return !!id && !rec.folderUnknown && thread.cwd === rec.entry.cwd && p.sessionSaved(thread.cwd, id, env)
}

/** The owner is told once what a warmed start found hanging and left out: at the first ordinary session without it. */
export function tellSkipped(rec: Rec, p: SdkThreadPort): void {
  if (rec.warm || !rec.mcpSkip?.untold) return
  delete rec.mcpSkip.untold
  const name = p.threads()?.find((t) => t.id === rec.id)?.name ?? rec.id
  void p.post(rec.id, mcpDroppedLine(name, rec.mcpSkip.names)).catch(() => undefined)
}

export function markWarm(rec: Rec, now: number): void {
  rec.warm = { entry: rec.entry, told: [] }
  rec.warmedAt = now
}

/** A warmed session holds a slot the other engine did not count: with more than the limit, it is the one to go. */
export const overLimit = (all: Iterable<Rec>, p: SdkThreadPort): boolean => {
  const max = p.maxLive?.() ?? null
  return max !== null && slots([...all], p) > max
}

/** Something is for this session now (a message, a control): it is an ordinary one from here, and says what it held back. */
export function useWarm(rec: Rec, p: SdkThreadPort): boolean {
  const told = rec.warm?.told
  if (!told) return false
  rec.warm = null
  tellSkipped(rec, p)
  sayLock(rec, p)
  for (const t of told) sayLaunchNotices(p, rec.id, t)
  return true
}

/** A Stop of a thread that waits for the plan's reset is for the file: a warmed one is the owner's from here, or the reset stays in it. */
export function forStop(rec: Rec | undefined, p: SdkThreadPort): Rec | undefined {
  if (rec?.entry.limit_reset) useWarm(rec, p)
  return rec
}

/** A plan gives the lock's line once per run, so it is kept past a warmed session that ends unused; the rest every plan says again. */
function sayLock(rec: Rec, p: SdkThreadPort): void {
  if (rec.lockNote) sayLaunchNotices(p, rec.id, { lockNote: rec.lockNote })
  rec.lockNote = null
}

export function tellLaunch(rec: Rec, p: SdkThreadPort, told: LaunchTold): void {
  if (rec.warm) {
    if (told.lockNote) rec.lockNote = told.lockNote
    else rec.warm.told.push(told)
    return
  }
  sayLock(rec, p)
  sayLaunchNotices(p, rec.id, told)
}

/** The entry as the file has it: a warmed session's thread still reads as it did, with the pid to end after a restart. */
export const publishedEntry = (rec: Rec): WorkerEntryT =>
  rec.warm ? { ...rec.warm.entry, pane_pid: rec.entry.pane_pid } : rec.entry

/** A state move of a warmed session: an end puts the entry back as it was, and a turn makes it an ordinary session. */
export function settleWarm(rec: Rec, to: SdkState): void {
  if (!rec.warm || to === 'starting' || to === 'idle' || to === 'stopping') return
  if (to !== 'running') rec.entry = publishedEntry(rec)
  rec.warm = null
}
