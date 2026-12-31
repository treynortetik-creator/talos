// The SDK runner's usage recorder: turns each `rate_limit_event` of a thread's query, and at the start of a session the SDK's `get_usage`
// probe (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`), into usage events. Each window of the file carries its own `at`: when
// that window was last reported (readingsFromUsageFile takes the earliest of it, the file's `at` and the mtime). The events are written as the
// SAME file the pane's status-line recorder writes, `workers/<thread>/usage.json`, so the usage pool, the governor and the Mac's
// WorkerUsage.swift read an SDK thread as they read a pane. The file also says `source: "sdk"` (the pane's recorder never does).
// A failed probe or write is told (audit), never read as "no limits"; neither stops the session.
import { lstatSync, readFileSync } from 'node:fs'
import {
  kindOfLimitId,
  readingsFromUsageFile,
  type SdkUsageEventT,
  SPEND_LIMIT_KIND,
  ThreadId,
  USAGE_FILE_MAX_BYTES,
  workerUsagePath,
} from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import type { Clock, SdkMessage, SdkQuery } from '../sdk-thread/port.ts'
import type { ClaudeScopedLimitNames } from './claude-usage-limits.ts'
import { SPEND_WINDOW_ID, usageEventFromRateLimit, usageFromProbe } from './sdk-usage-events.ts'
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from './t3-usage-types.ts'
import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from './usage-limits.ts'

/** The probe is given this long (a hung one is told, not waited for). */
export const PROBE_MS = 15_000
/** The usage file keeps at most this many windows (the status-line recorder's own limit). */
const FILE_WINDOWS_MAX = 6
const T3_SPEND_ID = 'monthly_spend'

type Spend = NonNullable<SdkUsageEventT['spend']>
type Track = {
  sessionId: string
  limits: ServerProviderUsageLimits | undefined
  names: ClaudeScopedLimitNames
  spend: Spend | undefined
  probed: boolean
  /** The query this track belongs to: another query of the thread (a start, a resume after a switch) starts a fresh track. */
  q: SdkQuery | null
  /** When each window (by its kind in the file) was last reported, epoch ms: only a window an event or the probe carried is moved. */
  times: Map<string, number>
  /** The ids of the windows an event of this track carried (a window only seeded from the old file was not given by any). */
  given: Set<string>
}

export type UsageRecorderDeps = {
  closed?: AbortSignal
  home: string
  clock: Clock
  audit: (event: string, fields?: Record<string, string>) => void
}

/** The key a window has in the usage file. */
const fileKind = (id: string): string => kindOfLimitId(id === T3_SPEND_ID ? SPEND_WINDOW_ID : id)

const kindOfWindow = (id: string): ServerProviderUsageWindow['kind'] =>
  id === 'five_hour' ? 'session' : id.startsWith('seven_day') ? 'weekly' : id === T3_SPEND_ID ? 'monthly' : 'other'

/**
 * T3 marks limits that were built from events alone (no probe yet) `probeFailed`. Here the windows are real readings, and a probe that
 * comes later must not replace them as if they were nothing, so the mark goes once there is a window. `unsupported` stays: it stops events.
 */
function settled(l: ServerProviderUsageLimits | undefined): ServerProviderUsageLimits | undefined {
  if (l?.unavailable?.reason !== 'probeFailed' || l.windows.length === 0) return l
  const { unavailable: _u, ...rest } = l
  return rest
}

export class SdkUsageRecorder {
  private readonly tracks = new Map<string, Track>()
  private readonly told = new Set<string>()

  constructor(private readonly d: UsageRecorderDeps) {}

  /** A late probe no longer owns this thread, even if the next query resumes the same session. */
  release(thread: string): void {
    const t = this.tracks.get(thread)
    if (t) t.q = null
    this.tracks.delete(thread)
  }

  /** One message of `thread`'s query. Never throws. */
  onMessage(thread: string, sessionId: string, m: SdkMessage, q: SdkQuery | null): void {
    try {
      const sid =
        typeof m.session_id === 'string' && m.session_id.length > 0 && m.session_id.length <= 64
          ? m.session_id
          : sessionId
      if (!ThreadId.safeParse(thread).success || !sid) return
      if (m.type === 'rate_limit_event') this.onRateLimit(thread, sid, m, q)
      else if (m.type === 'system' && m.subtype === 'init') this.probe(thread, sid, q)
    } catch (e) {
      this.tell('sdk_usage_failed', thread, (e as Error).message)
    }
  }

  private track(thread: string, sessionId: string, q: SdkQuery | null): Track {
    const had = this.tracks.get(thread)
    if (had?.sessionId === sessionId && (q === null || had.q === null || had.q === q)) {
      if (had.q === null && q !== null) had.q = q
      return had
    }
    // a new session or a new query of the thread starts from what its file holds (a restart of the bridge keeps the other windows,
    // each with its own time) and asks the probe again
    const times = new Map<string, number>()
    const t: Track = {
      sessionId,
      limits: this.seed(thread, sessionId, times),
      names: { overageIncluded: undefined },
      spend: undefined,
      probed: false,
      q,
      times,
      given: new Set(),
    }
    this.tracks.set(thread, t)
    return t
  }

  private seed(thread: string, sessionId: string, times: Map<string, number>): ServerProviderUsageLimits | undefined {
    const path = workerUsagePath(this.d.home, thread)
    try {
      const st = lstatSync(path)
      if (!st.isFile() || st.size > USAGE_FILE_MAX_BYTES) return undefined
      const nowMs = this.d.clock.now()
      const r = readingsFromUsageFile(JSON.parse(readFileSync(path, 'utf8')), { sessionId, nowMs, mtimeMs: st.mtimeMs })
      if (!r.ok) return undefined
      for (const x of r.readings) {
        const at = Date.parse(x.as_of ?? '')
        if (Number.isFinite(at)) times.set(x.kind, at)
      }
      const windows = r.readings.flatMap((x): ServerProviderUsageWindow[] =>
        x.percent === undefined
          ? []
          : [
              {
                id: x.kind === SPEND_LIMIT_KIND ? T3_SPEND_ID : x.kind,
                kind: kindOfWindow(x.kind === SPEND_LIMIT_KIND ? T3_SPEND_ID : x.kind),
                label: x.kind,
                usedPercent: x.percent,
                ...(x.resets_at ? { resetsAt: x.resets_at } : {}),
              },
            ],
      )
      return windows.length ? { checkedAt: new Date(nowMs).toISOString(), windows } : undefined
    } catch {
      return undefined // no file yet, or one that is not this session's: nothing to keep
    }
  }

  private onRateLimit(thread: string, sessionId: string, m: SdkMessage, q: SdkQuery | null): void {
    const info = (m as { rate_limit_info?: unknown }).rate_limit_info
    if (typeof info !== 'object' || info === null) return
    const t = this.track(thread, sessionId, q)
    const now = new Date(this.d.clock.now()).toISOString()
    const got = usageEventFromRateLimit(thread, info as never, t.names, now)
    if (!got) return
    t.limits = settled(
      applyUsageLimitsUpdate({ previous: t.limits, update: { windows: got.windows }, checkedAt: now }) ?? t.limits,
    )
    for (const w of got.windows) {
      t.times.set(fileKind(w.id), this.d.clock.now())
      t.given.add(w.id)
    }
    this.write(thread, t)
  }

  /** The `get_usage` probe, once per session, at its start. */
  private probe(thread: string, sessionId: string, q: SdkQuery | null): void {
    const t = this.track(thread, sessionId, q)
    if (t.probed) return
    t.probed = true
    const ask = q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
    if (!q || !ask) {
      this.tell('sdk_usage_probe_failed', thread, 'this SDK offers no usage probe')
      return
    }
    const startedAt = new Date(this.d.clock.now()).toISOString()
    let timer: unknown
    const timeout = new Promise<never>((_, reject) => {
      timer = this.d.clock.setTimeout(() => reject(new Error('the usage probe timed out')), PROBE_MS)
    })
    void Promise.race([ask.call(q, { skipBehaviors: true }), timeout])
      .then((res) => {
        if (this.d.closed?.aborted || this.tracks.get(thread) !== t) return // the session ended (or another began) meanwhile
        const probe = usageFromProbe(thread, res, startedAt)
        t.names = probe.names
        if (probe.event?.spend) t.spend = probe.event.spend
        const published = t.limits
        const resolved = resolveUsageLimitsAfterProbe({ published, probed: probe.limits }) ?? probe.limits
        const eventsWon = published !== undefined && resolved.windows === published.windows
        const ids = t.given
        // the probe is newer than what the events gave: its windows replace theirs by id; older: it only adds a window they never gave.
        // Either way a window the probe did not name stays (a model's own weekly window an event gave)
        const take = eventsWon ? probe.limits.windows.filter((w) => !ids.has(w.id)) : probe.limits.windows
        if (probe.limits.unavailable) t.limits = eventsWon ? published : resolved
        else {
          t.limits = settled(
            applyUsageLimitsUpdate({ previous: published, update: { windows: take }, checkedAt: startedAt }) ??
              published ??
              probe.limits,
          )
          for (const w of take) t.times.set(fileKind(w.id), Date.parse(startedAt))
        }
        if (probe.limits.unavailable?.reason === 'unsupported')
          this.tell('sdk_usage_probe_failed', thread, 'no plan limits on this account')
        else if (probe.limits.unavailable) this.tell('sdk_usage_probe_failed', thread, 'the probe gave no limits')
        this.write(thread, t)
      })
      .catch((e: unknown) => {
        if (!this.d.closed?.aborted && this.tracks.get(thread) === t)
          this.tell('sdk_usage_probe_failed', thread, e instanceof Error ? e.message : 'unknown')
      })
      .finally(() => this.d.clock.clearTimeout(timer))
  }

  /** The thread's windows as `workers/<thread>/usage.json`, in the shape the pane's status-line recorder writes. */
  private write(thread: string, t: Track): void {
    const windows = t.limits?.windows ?? []
    if (windows.length === 0) return
    const rate_limits: Record<string, Record<string, unknown>> = {}
    for (const w of windows) {
      const kind = fileKind(w.id)
      if (kind.length > 24 || Object.keys(rate_limits).length >= FILE_WINDOWS_MAX) continue
      const resets = w.resetsAt ? Date.parse(w.resetsAt) / 1000 : Number.NaN
      // a window without a time yet (the probe's `resolved` path) is stamped when it is first written, never again
      let at = t.times.get(kind)
      if (at === undefined) {
        at = this.d.clock.now()
        t.times.set(kind, at)
      }
      rate_limits[kind] = {
        at: at / 1000,
        used_percentage: w.usedPercent,
        ...(Number.isFinite(resets) ? { resets_at: resets } : {}),
        ...(w.id === T3_SPEND_ID && t.spend
          ? { used_usd: t.spend.usedUsd, limit_usd: t.spend.limitUsd, period: t.spend.period }
          : {}),
      }
    }
    const body = { v: 1, session_id: t.sessionId, source: 'sdk', at: this.d.clock.now() / 1000, rate_limits }
    try {
      writeFileAtomic(workerUsagePath(this.d.home, thread), JSON.stringify(body))
    } catch (e) {
      this.tell('sdk_usage_write_failed', thread, (e as Error).message)
    }
  }

  /** One audit line per distinct problem of a thread. */
  private tell(event: string, thread: string, why: string): void {
    const key = `${event}:${thread}:${why}`
    if (this.told.has(key)) return
    if (this.told.size > 200) this.told.clear()
    this.told.add(key)
    this.d.audit(event, { thread, why: why.slice(0, 200) })
  }
}
