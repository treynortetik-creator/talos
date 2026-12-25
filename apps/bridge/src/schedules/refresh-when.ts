// When the jobs are read from the scheduler again. A read starts Python, so the 30 s loop only looks whether one is worth it: a file of
// the scheduler moved (the watch can be late, or dead), a job runs, a time has passed that changes what a job shows, or five minutes
// went by. Opening Schedules always reads. Each function runs with `this` set to the ScheduleService.
import { readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MAX_SCHEDULES_PER_SNAPSHOT, type ScheduleSnapshotT } from '@talos-app/protocol'
import type { BridgeEnv } from '../config.ts'
import { realFileSync } from '../real-file.ts'
import { chronosCandidates, type Discovered, localZone } from './discovery.ts'
import { waiting } from './due-timer.ts'
import type { ScheduleService } from './service.ts'

export const READ_EVERY_MS = 5 * 60_000
/** Chronos calls the session's heartbeat stale after 180 s: only a beat after such a gap changes what a job shows. */
const BEAT_STALE_MS = 180_000

/** The last read that worked, as things were just before it; null after one that failed. `edge`: the next time a job's row changes by itself. */
export type LastRead = { at: number; files: string; disc: Discovered | null; edge: number } | null

const stamp = (path: string): string => {
  try {
    const s = statSync(path)
    return `${s.mtimeMs}:${s.size}:${s.ino}`
  } catch {
    return '-' // not there, or not readable: turning up is a change
  }
}

/** The scheduler's files in one line. Its home folder itself is left out: the heartbeat written there every minute moves it. */
export function filesMark(paths: string[], config: string): string {
  const [jobsFile, , jobsDir, stateDir, home] = paths // ChronosAdapter.pathsFrom
  if (!jobsFile || !jobsDir || !stateDir || !home) return ''
  let ids: string[] = []
  try {
    ids = readdirSync(jobsDir)
  } catch {
    // no prompts yet
  }
  const inHome = ['PAUSED', 'paused-jobs', 'headless.blocked'].map((f) => join(home, f))
  const texts = ids.flatMap((id) => [join(jobsDir, id, 'prompt.md'), join(jobsDir, id, 'guard.md')])
  return [jobsFile, config, stateDir, ...inHome, ...texts].map(stamp).join(' ')
}

const configOf = (env: BridgeEnv) => env.chronosConfig ?? join(env.userHome, '.config', 'chronos', 'config.json')

/** Every Chronos that could be the one in use, and its config: while none of them changes, `api version` has nothing new to say. */
export function programMark(env: BridgeEnv): string {
  const files = (env.chronosBin ? [env.chronosBin] : chronosCandidates(env)).flatMap((bin) => {
    try {
      const lib = join(dirname(realFileSync(bin)), '..', 'lib')
      return [bin, join(lib, 'chronoslib.py'), join(lib, 'chronos_api.py')]
    } catch {
      return [bin] // not there
    }
  })
  return [configOf(env), ...files].map((f) => `${f}=${stamp(f)}`).join(' ')
}

/** Taken before a read, so a change made during it counts as one after it. */
export function beforeRead(this: ScheduleService) {
  const files = filesMark(this.disc?.adapter.watchPaths() ?? [], configOf(this.ctx.env))
  // the zone counts as a file: in another one every job has another time
  return { at: this.now(), files: `${localZone()} ${files}`, disc: this.disc }
}

/** The first time after `at` when a job comes due or its window closes. */
export function edgeAfter(snap: ScheduleSnapshotT, at: number): number {
  const times = snap.schedules.flatMap((s) => [s.next_run, s.window_ends]).map((x) => (x ? Date.parse(x) : 0))
  return Math.min(...times.filter((x) => x > at))
}

function worthReading(this: ScheduleService): boolean {
  const last = this.lastRead
  const snap = this.lastGood
  if (!last || !snap || this.problem || snap.health.state === 'stuck') return true
  if (snap.schedules.some((s) => s.today === 'running')) return true
  const now = beforeRead.call(this)
  if (now.at < last.at || now.at - last.at >= READ_EVERY_MS || now.at >= last.edge) return true
  return now.files !== last.files || now.disc !== last.disc
}

/** The 30 s loop. */
export async function lookAtJobs(this: ScheduleService): Promise<void> {
  // the Mac slept past a job's time (its timer slept too), or the clock was put forward
  if (this.due.at !== null && this.now() >= this.due.at) return this.onDue()
  if (worthReading.call(this) || !this.lastGood) {
    await this.refresh(true)
    return
  }
  // these follow Talos's own files (an archived thread, a job's memory), and start nothing while there is nothing to do
  await this.pauseJobsOfArchivedThreads(this.lastGood)
  await this.syncBackgroundMemory(this.lastGood)
}

/** Is this file event only a heartbeat? The bridge's own (every minute) is news after a gap, the tick's (every 5) while it was missed. */
export function onlyBeat(this: ScheduleService, file: string | null | undefined): boolean {
  if (file?.startsWith('chronos.beat')) return !this.lastGood?.health.issues.some((i) => i.code === 'tick_missing')
  if (!file?.startsWith('session.beat')) return false
  const gap = this.now() - this.beatAt
  this.beatAt = this.now()
  return gap >= 0 && gap < BEAT_STALE_MS
}

/**
 * Whether Chronos must be asked which jobs a session may take. Not when the last read shows none waiting, held or running, none whose time
 * has come since, and nothing that could not be read; then only the session's heartbeat is due, which `chronos api due` writes too.
 */
export function mustAskDue(this: ScheduleService): boolean {
  const snap = this.lastGood
  if (!snap || !this.lastRead) return true // the last read failed: what it shows may be old
  if (snap.unreadable.length > 0 || snap.schedules.length >= MAX_SCHEDULES_PER_SNAPSHOT) return true
  if (snap.health.issues.some((i) => i.code === 'registry_unreadable') || waiting(snap, false).length > 0) return true
  const now = this.now()
  for (const s of snap.schedules) {
    if (s.runner === 'headless') continue
    // approved on the scheduler's own page, or ended: neither moves a file that is watched
    if (s.today === 'held' || s.today === 'running') return true
    if (s.next_run && Date.parse(s.next_run) <= now) return true
  }
  return !writeBeat.call(this)
}

/** Chronos's session.beat, as its write_session_beat does it: one stamp with its offset, by rename. False: not written, Chronos has to. */
function writeBeat(this: ScheduleService): boolean {
  const home = this.disc?.adapter.watchPaths()[4]
  if (!home) return false
  const beat = join(home, 'session.beat')
  const at = new Date(this.deps.chronosNow?.() ?? this.now()).toISOString()
  try {
    writeFileSync(`${beat}.tmp.${process.pid}`, `${at.slice(0, 19)}+00:00\n`, { mode: 0o600 })
    renameSync(`${beat}.tmp.${process.pid}`, beat)
    return true
  } catch {
    return false
  }
}
