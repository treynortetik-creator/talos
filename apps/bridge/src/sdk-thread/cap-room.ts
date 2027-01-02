// Room for one more SDK session when the live cap (`dedicated.max_live`) is reached. The pane engine's rule (worker-cap.ts planStart, the
// Mac's WorkerPolicy.planStart): a quiet session makes room; one whose child still runs background work is never that one, since a park
// ends the work. And none is parked for nothing: when parking every quiet one without work would still leave no room, all are left alone.
// The start then goes over the limit and says so if a quiet session works, else it waits and says for whom. The count comes down again
// when that work has ended, by the idle park or by the next start that needs the room.
// A quiet session used in the last minutes stays open as well while the Mac's memory has room (`keepLive`): else threads the owner goes
// back and forth between would park each other at every message. A start still waits when that many are in a turn.
import { CAP_HOLD_MS, DEFAULT_MAX_LIVE, WORKER_TIMING } from '@talos-app/protocol'
import { busyLine } from '../supervisor/bg-work.ts'
import { BACKGROUND_TASK_CEILING_MS, holdsBackground, reportDue } from './background-tasks.ts'
import type { SdkThreadPort } from './port.ts'
import { type Rec, staysUp } from './rec.ts'
import { idleVictim } from './runner-util.ts'
import { SDK_SLOT_STATES } from './states.ts'
import { capLoopLine } from './stop-reason.ts'

/**
 * Background work a park would cut, or its report that is still to come. Past the ceiling the idle park uses, a task whose end was never
 * reported protects no more: a session that said nothing for that long is a choice again, so it cannot keep its slot for ever.
 */
function works(rec: Rec, now: number): boolean {
  const quietMs = now - Date.parse(rec.entry.last_active_at ?? '')
  return (holdsBackground(rec) && !(quietMs >= BACKGROUND_TASK_CEILING_MS)) || reportDue(rec, now)
}

/** A session quiet for less than this is still in use: the owner may be reading its answer. */
const IN_USE_MS = 10 * 60_000

/** Below 24 GB keep one quiet session per 8 GB. Larger Macs keep their usual allowance for recent sessions. */
export function keepLiveFor(memoryBytes: number): number {
  const gb = memoryBytes / 2 ** 30
  return gb < 24 ? Math.max(1, Math.floor(gb / 8)) : Math.min(6, Math.floor(gb * (6 / 32)))
}

/** Keep the newest quiet sessions on smaller Macs. Give each turn a minute for follow-up work.
 * Check for pending messages and cards on disk only if there are enough idle sessions to matter. */
export function excessIdle(recs: Iterable<Rec>, p: SdkThreadPort, canRest: (r: Rec) => boolean): Rec[] {
  const keep = p.keepLive?.() ?? DEFAULT_MAX_LIVE
  if (keep >= DEFAULT_MAX_LIVE) return []
  const quiet = [...recs].filter(
    (r) => r.agent === null && r.state === 'idle' && !r.warm && !r.hasCrons && !holdsBackground(r) && !staysUp(r),
  )
  if (quiet.length <= keep) return []
  const now = p.clock.now()
  const free = quiet.filter(canRest)
  const oldest: Rec[] = []
  while (free.length > keep) {
    const r = idleVictim(free)!
    free.splice(free.indexOf(r), 1)
    if (now - Date.parse(r.entry.last_active_at ?? '') >= 60_000) oldest.push(r)
  }
  return oldest
}

/** Parked before any other: not used for a while, and no loop that would end with it. */
const unused = (r: Rec, now: number): boolean =>
  !r.hasCrons && !(now - Date.parse(r.entry.last_active_at ?? '') < IN_USE_MS)

/** A chat kept up for Remote Control takes no slot while it rests: it is never parked, so the other threads would wait for it for ever. */
const holdsSlot = (r: Rec): boolean => SDK_SLOT_STATES.includes(r.state) && !(r.state === 'idle' && staysUp(r))

/** How many sessions hold a slot. */
export const slotsHeld = (recs: Iterable<Rec>): number => [...recs].filter(holdsSlot).length

/**
 * Room for one more: `free` (a slot is free, no limit is known, or only sessions still in use could make room and there are fewer than
 * `keep`; a limit set below the default is kept strictly), the session to park first (only when parking quiet ones without work can bring
 * the count under the limit), `over` (it cannot, since quiet ones still work: start over the limit), or `hold` (it cannot,
 * since the slots are in a turn or the pane engine's: `elsewhere`).
 */
export function roomFor(
  recs: Iterable<Rec>,
  now: number,
  max: number | null,
  elsewhere: number,
  keep: number | null,
  canRest: (r: Rec) => boolean,
): Rec | 'free' | 'over' | 'hold' {
  const all = [...recs]
  const held = slotsHeld(all) + elsewhere
  if (max === null || held < max) return 'free'
  const warmed = all.find((r) => r.warm && r.state !== 'stopping') // nothing was ever sent into it: it goes first
  if (warmed) return warmed
  const quiet = all.filter((r) => r.state === 'idle' && !staysUp(r))
  const free = quiet.filter((r) => (keep !== null && keep < DEFAULT_MAX_LIVE ? canRest(r) : !works(r, now)))
  if (held - free.length >= max) return free.length < quiet.length ? 'over' : 'hold'
  const old = free.filter((r) => unused(r, now))
  if (held - old.length >= max && max >= DEFAULT_MAX_LIVE && held < (keep ?? 0)) return 'free'
  return idleVictim(old) ?? idleVictim(free) ?? 'hold'
}

/** A thread's name inside a line: no control or invisible characters, no quotes that would end it early, at most 40 characters. */
function nameIn(name: string): string {
  const plain = [...name.replace(/[\p{C}\p{Zl}\p{Zp}"]+/gu, ' ').trim()]
  return plain.length > 40 ? `${plain.slice(0, 39).join('')}…` : plain.join('')
}

/** The wait (its start) a thread was last told about, and when it was last told that it started over the limit. */
const waitTold = new WeakMap<Rec, number>()
const overTold = new WeakMap<Rec, number>()
/** Threads whose start parked a session and is not up yet: another message can take that slot, and the start then goes over the limit. */
const parkedFor = new WeakSet<Rec>()

/** `victim` is parked now to make room for `rec`: noted for `overLine`, and the victim's own line when a loop ends with it. */
export function parkLine(rec: Rec, victim: Rec, name: string): string | null {
  parkedFor.add(rec)
  return capLoopLine(name, victim.hasCrons)
}

/** The line for a message that waits for room, once per wait; null: told already, given up, or no message waits (a session control has its own line). */
export function waitingLine(
  rec: Rec,
  recs: Iterable<Rec>,
  max: number | null,
  elsewhere: number,
  nameOf: (id: string) => string,
): string | null {
  if (!rec.owed || rec.holdSince === null || waitTold.get(rec) === rec.holdSince) return null
  waitTold.set(rec, rec.holdSince)
  // a quiet session is not what it waits for, and one that is being ended does not run on: neither is named
  const others = [...recs].filter((r) => r !== rec)
  const by = others.find((r) => r.state === 'running') ?? others.find((r) => r.state === 'starting')
  const name = by ? nameIn(nameOf(by.id)) : ''
  // a slot of the pane engine comes here as a count only: no name
  const who = name === '' ? 'another thread' : `"${name}"`
  const does = !by && elsewhere === 0 && others.some((r) => r.state === 'stopping') ? 'stopping' : 'running'
  return `This thread is waiting for room: ${who} is still ${does}, and the limit is ${max} at a time. Talos keeps trying to start it for up to ${CAP_HOLD_MS / 60_000} minutes.`
}

/**
 * A start is up. One that went over the limit is logged and gets its line, at most one per thread in the notice window (the pane engine's
 * rule); it never says that nothing was stopped when a session was parked for this start.
 */
export function overLine(rec: Rec, over: boolean, p: Pick<SdkThreadPort, 'audit' | 'clock'>): string | null {
  const parkedOne = parkedFor.delete(rec)
  if (!over) return null
  p.audit('sdk_start_over_limit', { thread: rec.id })
  const now = p.clock.now()
  const last = overTold.get(rec)
  if (last !== undefined && now - last < WORKER_TIMING.notice_debounce_s * 1000) return null
  overTold.set(rec, now)
  return parkedOne ? busyLine.replace(' and nothing was stopped', '') : busyLine
}
