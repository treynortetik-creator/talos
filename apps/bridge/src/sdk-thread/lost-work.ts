// Background work a restart of the helper ended (an update restarts it): the child's group goes with the bridge, and every command the
// thread had running with it. The names of what runs are kept in the thread's entry (background-tasks.ts `runningWork`), so the next
// bridge wakes the thread once and tells it which are gone. A thread the owner parked or stopped has none to be told.
import { lostWords } from '../supervisor/main-helpers-note.ts'
import type { StoredSdk } from './port.ts'
import type { Rec } from './rec.ts'

/** A thread that was last at work longer ago than this is not woken: its work is old news. The same day as Main's helpers get. */
const MAX_AGE_MS = 24 * 3_600_000

/** A thread is woken for lost work at most this often: a helper that keeps dying must not wake it again and again. */
const WAKE_EVERY_MS = 3_600_000

/** How long (ms) the wake for the lost work must still wait. */
export const wakeWaitMs = (rec: Rec, nowMs: number): number =>
  rec.workWokeAt === null ? 0 : Math.min(WAKE_EVERY_MS, Math.max(0, rec.workWokeAt + WAKE_EVERY_MS - nowMs))

/** What the last bridge's end cut off here, from the saved entry; none for a session that was off, on its way out, or never came up. */
export function lostWork(s: StoredSdk, nowMs: number): string[] {
  const { state, last_active_at } = s.entry
  if (state === 'off' || state === 'stopping' || state === 'parking') return []
  return nowMs - Date.parse(last_active_at ?? '') < MAX_AGE_MS ? (s.background ?? []) : []
}

/** `line` (the pointer, when a message waits too) with the word on the lost work, which is then told. No line: a wake for that alone, at `wokeAt`. */
export function withLostWork(rec: Rec, line: string | null, wokeAt?: number): string {
  const lost = lostWords('This background work was', rec.lostWork)
  rec.lostWork = []
  if (wokeAt !== undefined) rec.workWokeAt = wokeAt
  return [line, lost].filter(Boolean).join(' ')
}
