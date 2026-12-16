// Every session's latest plan-usage reading, and the newest per limit kind (packages/protocol usage-readings.ts says why).
//
// Main's readings come from the Talos mod's state. The mod re-sends its state every few seconds whether or not Claude Code has
// heard anything new, so the time of a reading is the last state (its `at`, the mod's sync) that was evidence it was fresh: one
// whose figures changed, or one sent while a turn ran or just as it ended, since a running turn is what makes API calls. The first reading of a session that is idle is of
// unknown age and carries no time: it loses to any timed reading. KNOWN LIMITATION: one long tool call inside a turn counts as
// fresh for its whole run.
//
// A thread session's readings come from its usage file (written by its status line), for the session id workers.json names for
// the thread, read on the hub's poll. A thread that leaves workers.json leaves its readings behind; a parked one keeps them, since
// they are still the newest the pool has. A file that cannot be read or parsed gives that thread no reading and one log line per
// distinct problem: the figure the app shows then carries its true (older) time, never a fresh-looking one.
import { lstatSync, readFileSync } from 'node:fs'
import {
  MAX_THREAD_SESSION_STATES,
  MOD_LIVE_WINDOW_MS,
  newestReadings,
  type RateLimitT,
  readingsFromUsageFile,
  type SessionStateT,
  USAGE_AS_OF_FEATURE,
  USAGE_FILE_MAX_BYTES,
  USAGE_SPEND_FEATURE,
  type WorkersFileT,
  withoutAsOf,
  withoutSource,
  withoutSpend,
  workerUsagePath,
} from '@talos-app/protocol'
import type { Logger } from '../log.ts'
import { mainSessionHome } from '../main-wake.ts'
import type { SpendMeter } from '../usage/spend-meter.ts'

type MainTrack = { session: string; readings: RateLimitT[]; history: RateLimitT[]; busy: boolean; at: number }
type ThreadTrack = {
  fileKey: string
  readings: RateLimitT[]
  problem?: string
  file?: { raw: unknown; sessionId: string; mtimeMs: number; checkedAt?: number }
}

// What makes two readings the same figure, whatever their age; a reset written two ways is one moment.
const windowKey = ({ as_of: _a, resets_at, ...limit }: RateLimitT) =>
  JSON.stringify({ ...limit, resets_at: resets_at && Date.parse(resets_at) })

export class UsagePool {
  private main: MainTrack | undefined
  private readonly threads = new Map<string, ThreadTrack>()
  private asOfOk = false
  private spendOk = false

  /** `spend`: the company spend meter's schedule and reading (usage/spend-meter.ts); none, and the pool is what it always was. */
  constructor(
    private readonly log?: Logger,
    private spend?: SpendMeter,
  ) {}

  /** The live server hands over the meter once it knows a `claude` it may run (server.ts). */
  attachSpend(spend: SpendMeter | undefined): void {
    this.spend = spend
  }

  /** A phone opened the app: the spend meter may ask again. */
  onAppOpen(nowMs: number): void {
    this.spend?.onOpen(nowMs)
  }

  /** Stop the spend meter (the bridge is stopping). */
  close(): void {
    this.spend?.close()
  }

  /** From `ready.features`: `as_of` goes to the app only through a relay that lists USAGE_AS_OF_FEATURE. */
  setRelayFeatures(features: readonly string[]): void {
    this.asOfOk = features.includes(USAGE_AS_OF_FEATURE)
    this.spendOk = features.includes(USAGE_SPEND_FEATURE)
  }

  /** Main's readings with their times. `state` is main's LIVE state (undefined when the mod is not live). */
  private mainReadings(state: SessionStateT | undefined, nowMs: number): RateLimitT[] {
    if (!state) {
      // Across a disconnect, an earlier busy state cannot date the end of a turn.
      if (this.main) this.main.busy = false
      return this.main?.readings.filter((r) => r.as_of !== undefined) ?? []
    }
    const busy = state.busy === true || state.compacting === true
    const was = this.main?.session === state.session_id ? this.main : undefined
    // the mod's own time for this state (its last sync), never later than now
    const sent = Date.parse(state.at)
    const at = Number.isFinite(sent) ? Math.min(sent, nowMs) : nowMs
    const turnEnded = was?.busy && at >= was.at && at - was.at <= MOD_LIVE_WINDOW_MS
    const fresh = withoutAsOf(state.rate_limits)
    const previousOf = (r: RateLimitT) => was?.history.find((w) => windowKey(w) === windowKey(r))
    // Nothing says the windows update separately. When any figure moved, the sync as a whole is news, so every window it
    // carries is dated now: the governor never gets more permissive from a guess about which window moved.
    const moved = was !== undefined && fresh.some((r) => !previousOf(r))
    const readings = fresh.map((r) => {
      const previous = previousOf(r)
      // a carried date is never later than this sync: a clock moved back must not leave a future as_of
      const carried = previous?.as_of && Date.parse(previous.as_of) > at ? new Date(at).toISOString() : previous?.as_of
      const asOf = busy || turnEnded || moved ? new Date(at).toISOString() : carried
      return asOf ? { ...r, as_of: asOf } : r
    })
    // A sync can omit windows. Keep their ages for comparison without publishing absent readings.
    const missing = was?.history.filter((old) => !readings.some((r) => r.kind === old.kind)) ?? []
    const history = [...readings, ...missing].slice(0, 6) // SessionState carries at most six windows
    this.main = { session: state.session_id, readings, history, busy, at }
    return readings
  }

  /** Reads each thread session's usage file (the hub's poll). */
  readThreads(talosHome: string, file: WorkersFileT | null, nowMs: number, mainSession?: string): void {
    this.spend?.tick(nowMs) // the poll is the meter's clock
    if (mainSession) this.readThread('#main', workerUsagePath(mainSessionHome(talosHome), 'main'), mainSession, nowMs)
    else this.threads.delete('#main')
    if (!file) return
    const seen = new Set<string>()
    for (const [thread, e] of Object.entries(file.threads)) {
      if (!e.session_id) continue
      if (seen.size >= MAX_THREAD_SESSION_STATES) break
      seen.add(thread)
      this.readThread(thread, workerUsagePath(talosHome, thread), e.session_id, nowMs)
    }
    for (const t of [...this.threads.keys()]) if (t !== '#main' && !seen.has(t)) this.threads.delete(t)
  }

  private readThread(thread: string, path: string, sessionId: string, nowMs: number): void {
    const had = this.threads.get(thread)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(path)
    } catch {
      // no file yet: the session has had no API response, or this Mac's app predates the recorder
      this.threads.set(thread, { fileKey: 'none', readings: [] })
      return
    }
    const fileKey = `${sessionId}:${st.ino}:${st.size}:${st.mtimeMs}`
    if (had?.fileKey === fileKey) {
      this.threadReadings(thread, had, nowMs)
      return
    }
    const fail = (problem: string) => {
      if (had?.problem !== problem) this.log?.warn('thread usage reading not used', { thread, problem })
      this.threads.set(thread, { fileKey, readings: [], problem })
    }
    if (!st.isFile()) {
      fail('not a plain file')
      return
    }
    if (st.size > USAGE_FILE_MAX_BYTES) {
      fail('too big')
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      // the file's own text never goes into the log
      fail('unreadable')
      return
    }
    const track: ThreadTrack = { fileKey, readings: [], file: { raw, sessionId, mtimeMs: st.mtimeMs } }
    if (had?.problem) track.problem = had.problem
    this.threads.set(thread, track)
    this.threadReadings(thread, track, nowMs)
  }

  private threadReadings(thread: string, track: ThreadTrack, nowMs: number): RateLimitT[] {
    const file = track.file
    if (!file) return track.readings
    // A valid file stays valid as time advances. A future file stays in the future as time retreats.
    if (file.checkedAt !== undefined) {
      const stillValid = !track.problem && nowMs >= file.checkedAt
      const stillAhead = track.problem === 'time ahead of the clock' && nowMs <= file.checkedAt
      if (stillValid || stillAhead) return track.readings
    }
    file.checkedAt = nowMs
    const result = readingsFromUsageFile(file.raw, { sessionId: file.sessionId, mtimeMs: file.mtimeMs, nowMs })
    track.readings = result.ok ? result.readings : []
    if (result.ok) delete track.problem
    else {
      if (result.reason !== 'another session' && track.problem !== result.reason)
        this.log?.warn('thread usage reading not used', { thread, problem: result.reason })
      track.problem = result.reason
      if (result.reason !== 'time ahead of the clock') delete track.file
    }
    return track.readings
  }

  /** The newest reading per kind across main (live state) and every thread session, with `as_of`. */
  readings(mainState: SessionStateT | undefined, nowMs: number, opts: { maxAgeMs?: number } = {}): RateLimitT[] {
    const company = this.spend?.reading()
    const sources = [
      this.mainReadings(mainState, nowMs),
      ...[...this.threads].map(([thread, track]) => this.threadReadings(thread, track, nowMs)),
      ...(company ? [[company]] : []),
    ]
    return newestReadings(sources, nowMs, opts)
  }

  /** Main's state as the app gets it: the pooled readings, `as_of` only when the relay passes it. */
  forApp(state: SessionStateT, nowMs: number): SessionStateT {
    const pooled = this.readings(state, nowMs)
    const timed = this.asOfOk ? pooled : withoutAsOf(pooled)
    const dollars = this.spendOk ? timed : withoutSpend(timed)
    // `source` is the bridge's own marker (usage.json): it never goes out
    return { ...state, rate_limits: withoutSource(dollars) }
  }
}
