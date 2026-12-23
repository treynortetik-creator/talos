// Ported from t3code packages/client-runtime/src/state/threadSettled.ts, commit a154aa719262b714f65e043f020516cfb3764ef1, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// T3's snooze choices (resolveSnoozePresets, resolveCustomSnooze): the times, the order, leaving out a time that has passed
// or is already listed. Ours: four fixed choices instead of a settings list, the clock of the owner's time zone instead of
// the device's.
import { dayKey, formatTime, whenLabel, zoneSuffix } from '../schedules/logic.ts'
import { deviceZone, wallInstant } from '../schedules/zones.ts'

export type SnoozeChoice = { label: string; until: number }

/** "YYYY-MM-DD", `days` calendar days after the day it is at `nowMs` in `tz`. */
function dayAhead(nowMs: number, tz: string, days: number): string {
  const d = new Date(`${dayKey(nowMs, tz)}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** The choices at `nowMs`, soonest first. One that is no later than an hour from now is left out,
 *  and so is one after `backBy`, when a request comes back whatever is chosen: "Tomorrow morning" must not mean tonight. */
export function snoozeChoices(nowMs: number, tz: string, backBy = Number.POSITIVE_INFINITY): SnoozeChoice[] {
  const weekday = new Date(`${dayKey(nowMs, tz)}T00:00:00Z`).getUTCDay()
  const toMonday = (1 - weekday + 7) % 7 || 7
  const all: Array<[label: string, days: number, time: string]> = [
    ['Later today', 0, '18:00'],
    ['Tomorrow morning', 1, '09:00'],
    [toMonday === 7 ? 'Next Monday' : 'Monday', toMonday, '09:00'],
  ]
  const hour = nowMs + 3_600_000
  // a request with less than an hour left comes back before then: the choice says so instead of "In an hour"
  const out: SnoozeChoice[] = [
    backBy < hour ? { label: 'Shortly before it runs out', until: backBy } : { label: 'In an hour', until: hour },
  ]
  for (const [label, days, time] of all) {
    const until = wallInstant(dayAhead(nowMs, tz, days), time, tz)
    if (until === null || until <= hour || until > backBy || out.some((c) => c.until === until)) continue
    out.push({ label, until })
  }
  return out
}

/** The instant of a picked date and time on the owner's clock; null when it is not a real time in the future. */
export function pickedSnooze(date: string, time: string, tz: string, nowMs: number): number | null {
  const until = wallInstant(date, time, tz)
  // a day the calendar does not have (30 February) would roll over to another one
  if (until === null || dayKey(until, tz) !== date || until <= nowMs) return null
  return until
}

const zone = (ms: number, tz: string) => zoneSuffix(new Date(ms).toISOString(), tz, deviceZone())

/** "today 3:30 PM", "tomorrow 9:00 AM", "Mon 9:00 AM"; with the zone when this device's clock shows another time. */
export const snoozeWhen = (ms: number, nowMs: number, tz: string): string =>
  `${whenLabel(new Date(ms).toISOString(), nowMs, tz)}${zone(ms, tz)}`

/** The same after the word "until": "3:30 PM" is today's. */
export const untilWords = (ms: number, nowMs: number, tz: string): string =>
  snoozeWhen(ms, nowMs, tz).replace(/^today /, '')

/** The time beside a choice. Its name says the day, except for a Monday a week away. */
export const choiceTime = (c: SnoozeChoice, nowMs: number, tz: string): string =>
  c.label === 'Next Monday'
    ? snoozeWhen(c.until, nowMs, tz)
    : `${formatTime(new Date(c.until).toISOString(), tz)}${zone(c.until, tz)}`
