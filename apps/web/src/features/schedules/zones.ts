// Whose clock a schedule's time is on (docs/SCHEDULES.md S5.2 "Time zones"). A job runs on the Mac's clock; the owner may be
// reading on a phone in another zone. Zones are compared by their real offset at the instant shown, never by name: two names
// for one clock are a match. No React here.

/** The zone of the device in the owner's hand; null when it does not say. */
export function deviceZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

const MIN = 60_000
const readers = new Map<string, Intl.DateTimeFormat>()

/** Minutes `tz` is ahead of UTC at `ms`; null for a zone this device does not know. */
export function offsetMinutes(ms: number, tz: string): number | null {
  if (Number.isNaN(ms)) return null
  try {
    let f = readers.get(tz)
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
      })
      readers.set(tz, f)
    }
    const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, Number(x.value)]))
    const wall = Date.UTC(p.year as number, (p.month as number) - 1, p.day, p.hour, p.minute)
    return Math.round((wall - Math.floor(ms / MIN) * MIN) / MIN)
  } catch {
    return null
  }
}

/** True when the two zones show the same clock at `ms`. A zone that is missing or unknown cannot be told apart: also true. */
export function sameClock(ms: number, a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a === b) return true
  const x = offsetMinutes(ms, a)
  const y = offsetMinutes(ms, b)
  return x === null || y === null || x === y
}

/**
 * The instant a wall-clock time ("2026-11-01", "01:30") means in `tz`, as Chronos reads it (localize in chronoslib.py): a time
 * that happens twice is the first one, and one the clock skips is the first minute after the gap. Null when it cannot be read.
 */
export function wallInstant(date: string, time: string, tz: string): number | null {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null
  const wall = Date.parse(`${date}T${time}:00Z`)
  if (Number.isNaN(wall)) return null
  // the offsets on either side of the time: they differ only when the clock changes near it
  const before = offsetMinutes(wall - 1440 * MIN, tz)
  const after = offsetMinutes(wall + 1440 * MIN, tz)
  if (before === null || after === null) return null
  const early = wall - Math.max(before, after) * MIN
  const late = wall - Math.min(before, after) * MIN
  const reads = (ms: number) => ms + (offsetMinutes(ms, tz) ?? 0) * MIN
  if (reads(early) === wall) return early
  if (reads(late) === wall) return late
  // skipped: the first minute whose clock is past the time asked for
  let [lo, hi] = [early, late]
  while (hi - lo > MIN) {
    const mid = lo + Math.floor((hi - lo) / MIN / 2) * MIN
    if (reads(mid) > wall) hi = mid
    else lo = mid
  }
  return hi
}

/** For a wall-clock time the clock of `tz` skips on that date: the instant it goes on, the first minute after the gap. Null for a time that exists. */
export function skippedTo(date: string, time: string, tz: string): number | null {
  const ms = wallInstant(date, time, tz)
  if (ms === null) return null
  const reads = new Date(ms + (offsetMinutes(ms, tz) ?? 0) * MIN).toISOString().slice(0, 16)
  return reads === `${date}T${time}` ? null : ms
}
