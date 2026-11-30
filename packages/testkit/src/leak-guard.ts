// The test leak guard's core: what one test FILE changed in the process and did not put back. A runner's setup takes a snapshot() when
// the file starts and calls leaksSince() when it ends; every returned line is one leak, in plain words, and a non-empty list fails
// that file. Pure: no runner is imported here (apps/bridge/test/preload-leak-guard.ts is the bun side, vitest.leak-guard.ts the vitest
// side). Env values are never read into a message: a value can be a secret, so only key names appear.
//
// On 2026-11-27 one bridge test moved the shared real clock 20 s ahead and never put it back; 241 tests failed far from the cause.

import os from 'node:os'

/** What the guard compares: process-wide state a test file can change. */
export interface Snap {
  cwd: string
  env: Record<string, string | undefined>
  date: DateConstructor
  dateNow: () => number
  timers: Record<TimerName, unknown>
  /** wall clock and monotonic clock read together at the start, to tell a moved wall clock from time passing */
  wall: number
  perf: number
  /** seconds the machine has been up, from the kernel: it keeps counting while the machine sleeps, which `perf` does not on macOS */
  uptime: number
  umask: number | undefined
  timeZone: string | undefined
}

const TIMER_NAMES = ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask'] as const
type TimerName = (typeof TIMER_NAMES)[number]

/** More than this between the wall clock and the monotonic clock is a moved clock (bun's setSystemTime, fake timers left on). */
export const CLOCK_MOVED_MS = 1000
/** The uptime check's own margin: os.uptime() has whole-second steps on some systems. */
export const UPTIME_SLACK_MS = 2500

// Env keys named with their role, so the failure says what a changed HOME or TZ breaks.
const SPECIAL_ENV: Record<string, string> = { HOME: ' (the home folder)', TZ: ' (the time zone)' }

const readUmask = (): number | undefined => {
  try {
    return process.umask()
  } catch {
    return undefined // a worker thread cannot read it
  }
}

const readTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

export function snapshot(): Snap {
  const timers = {} as Record<TimerName, unknown>
  for (const n of TIMER_NAMES) timers[n] = (globalThis as Record<string, unknown>)[n]
  return {
    cwd: process.cwd(),
    env: { ...process.env },
    date: globalThis.Date,
    dateNow: globalThis.Date.now,
    timers,
    wall: Date.now(),
    perf: performance.now(),
    uptime: os.uptime(),
    umask: readUmask(),
    timeZone: readTimeZone(),
  }
}

/** The two clock readings leaksSince compares; a unit test passes its own, a runner never does. */
export interface ClockReading {
  wall: number
  perf: number
  /** absent in a unit test that only moves `wall` and `perf`: then the uptime check agrees with `perf` */
  uptime?: number
}

/** Every leak since `snap`, one plain sentence each; empty when the process is as the file found it. */
export function leaksSince(
  snap: Snap,
  at: ClockReading = { wall: Date.now(), perf: performance.now(), uptime: os.uptime() },
): string[] {
  const leaks: string[] = []

  let cwd: string | undefined
  try {
    cwd = process.cwd()
  } catch {
    cwd = undefined // the folder was removed while it was the cwd: that is a leak too
  }
  if (cwd !== snap.cwd) leaks.push('cwd changed')

  const keys = [...new Set([...Object.keys(snap.env), ...Object.keys(process.env)])].sort()
  for (const k of keys) {
    const before = snap.env[k]
    const after = process.env[k]
    if (before === after) continue
    const what = before === undefined ? 'added' : after === undefined ? 'removed' : 'changed'
    leaks.push(`env ${k} ${what}${SPECIAL_ENV[k] ?? ''}`)
  }

  if (globalThis.Date !== snap.date) leaks.push('Date replaced (fake timers or a clock stub left on)')
  else if (globalThis.Date.now !== snap.dateNow) leaks.push('Date.now replaced')
  const replaced = TIMER_NAMES.filter((n) => (globalThis as Record<string, unknown>)[n] !== snap.timers[n])
  if (replaced.length > 0) leaks.push(`fake timers left on (${replaced.join(', ')} replaced)`)

  // the wall clock moved against the monotonic clock: time passing moves both the same, a moved clock only one
  // A sleeping Mac stops `perf` but not the wall clock, so `perf` alone would call a nap a moved clock: the kernel's uptime, which
  // counts through sleep and which no clock stub touches, has to agree before it is one.
  const drift = at.wall - snap.wall - (at.perf - snap.perf)
  const upDrift = at.uptime === undefined ? drift : at.wall - snap.wall - (at.uptime - snap.uptime) * 1000
  if (Math.abs(drift) > CLOCK_MOVED_MS && Math.abs(upDrift) > UPTIME_SLACK_MS) {
    const s = Math.round(Math.abs(drift) / 1000)
    leaks.push(`clock moved ${s} s ${drift > 0 ? 'ahead' : 'behind'}`)
  }

  if (snap.umask !== undefined) {
    const u = readUmask()
    if (u !== undefined && u !== snap.umask) leaks.push(`umask changed (${snap.umask.toString(8)} to ${u.toString(8)})`)
  }
  const tz = readTimeZone()
  if (snap.timeZone !== undefined && tz !== undefined && tz !== snap.timeZone) leaks.push('time zone changed')

  return leaks
}

/** The one failure message every runner throws: the file, then each leak. */
export function leakMessage(file: string, leaks: string[]): string {
  return `${file} left process state changed (restore it in afterEach/afterAll, or use the testkit's own helpers): ${leaks.join('; ')}`
}
