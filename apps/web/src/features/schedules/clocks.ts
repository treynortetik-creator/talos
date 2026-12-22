// The words that say whose clock a job's time is on, with the time on both, when this device and the Mac show different times
// (docs/SCHEDULES.md S5.2 "Time zones"): "3:00 PM New York time, 12:00 PM where you are". Empty or plain when they match.
import type { ScheduleT } from '@talos-app/protocol'
import { dayKey, formatTime, WEEKDAYS, whenLabel, zoneShort } from './logic.ts'
import { sameClock, wallInstant } from './zones.ts'

/** A zone as a person says it: "New York time". One named for no place keeps its short name ("UTC"). */
function clockName(ms: number, tz: string): string {
  if (!tz.includes('/') || tz.startsWith('Etc/')) return zoneShort(ms, tz)
  return `${(tz.split('/').pop() ?? tz).replaceAll('_', ' ')} time`
}

/**
 * The next time a schedule fires after `nowMs`, on the Mac's clock. Only for a time that has no answer from Chronos yet (a form
 * being filled in) or none on screen (a paused job): Chronos's own `next_runs` are shown wherever there are some.
 */
export function nextFire(when: ScheduleT['when'] | null, nowMs: number, tz: string): number | null {
  if (!when || when.type === 'events') return null
  if (when.type === 'once') return wallInstant(when.at.slice(0, 10), when.at.slice(11, 16), tz)
  const times = when.type === 'times' ? when.times : [when.time]
  const daysOf = when.type === 'times' ? when.days : when.type === 'days' ? when.days : when.type
  const start = Date.parse(`${dayKey(nowMs, tz)}T00:00:00Z`)
  // a year reaches every day of the month, and every weekday
  for (let i = 0; i <= 366; i++) {
    const day = new Date(start + i * 86_400_000)
    const weekday = WEEKDAYS[(day.getUTCDay() + 6) % 7] as (typeof WEEKDAYS)[number]
    const due =
      when.type === 'monthdays'
        ? when.days.includes(day.getUTCDate())
        : daysOf === 'daily' ||
          (daysOf === 'weekdays' ? weekday !== 'sat' && weekday !== 'sun' : daysOf.includes(weekday))
    if (!due) continue
    const fires = times
      .map((t) => wallInstant(day.toISOString().slice(0, 10), t, tz))
      .filter((ms): ms is number => ms !== null && ms > nowMs)
    if (fires.length > 0) return Math.min(...fires)
  }
  return null
}

/**
 * The time of a job on both clocks, for a place that shows no date: "3:00 PM New York time, 12:00 PM where you are", with "the
 * day before" or "the day after" when it falls on another day here. Null when the two clocks agree at that run.
 */
export function bothTimes(ms: number | null, macTz: string, hereTz: string | null): string | null {
  if (ms === null || !hereTz || sameClock(ms, macTz, hereTz)) return null
  const iso = new Date(ms).toISOString()
  const dayOf = (tz: string) => Date.parse(`${dayKey(ms, tz)}T00:00:00Z`)
  const shift = Math.sign(dayOf(hereTz) - dayOf(macTz))
  const day = shift < 0 ? ', the day before' : shift > 0 ? ', the day after' : ''
  return `${formatTime(iso, macTz)} ${clockName(ms, macTz)}, ${formatTime(iso, hereTz)} where you are${day}`
}

/**
 * A run still to come: "tomorrow 3:00 PM", and on two clocks "tomorrow 3:00 PM New York time, 12:00 PM where you are". Each
 * clock counts its own days, so the second names its day whenever the words differ ("tomorrow 1:00 AM New York time, today 10:00 PM where you are").
 */
export function whenOnBoth(iso: string, nowMs: number, macTz: string, hereTz: string | null): string {
  const ms = Date.parse(iso)
  const mac = whenLabel(iso, nowMs, macTz)
  if (!hereTz || sameClock(ms, macTz, hereTz)) return mac
  const time = formatTime(iso, hereTz)
  const dayWords = (label: string, t: string) => label.slice(0, label.length - t.length)
  const here = whenLabel(iso, nowMs, hereTz)
  const sameDay = dayWords(mac, formatTime(iso, macTz)) === dayWords(here, time)
  return `${mac} ${clockName(ms, macTz)}, ${sameDay ? time : here} where you are`
}
