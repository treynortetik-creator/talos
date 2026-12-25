// Health alarms, relay side (docs/V2-FEATURES.md V2.3; the hourly external check of V2.4 is dropped, owner 2026-10-29).
// The watchdog owns every Mac-side alert: `session_stopped` after 5 minutes without a bridge (once per outage, and not
// within MAC_ALERT_MIN_GAP_MIN of the previous one), `mac_back` only if a down push went out in that outage, `mod_quiet`
// once per outage. A Mac-side alert inside the quiet window is held; at the window's end the condition is re-checked and
// the alert is sent only if it still holds, so a laptop asleep all night produces nothing. The flags live in store state, so
// a redeploy does not repeat an alert. An alert nobody's phone took is tried again while its condition holds (`retry`).
// All of it is clock-driven (one poll), never a socket event: a laptop that opens and
// shuts five times an evening is one push.

import type { AgentConfigT } from '@talos-app/protocol'
import {
  DISK_LOW_BYTES,
  DISK_RECOVERED_BYTES,
  HEALTH_FEATURE,
  HealthBeat,
  type HealthBeatT,
  type HealthStatusT,
  isQuiet,
  type MacProblemT,
  type RelayProblemT,
} from '@talos-app/protocol'
import { bridgeAuthRefusedAt } from '../auth/contract.ts'
import type { RelayEnv } from '../env.ts'
import type { Bus, Clock, Logger } from '../services.ts'
import { RELEASE, VERSION } from '../version.ts'
import { bridgeSeenAt } from './bridge-seen.ts'
import { needsYouRefused } from './card-reminder.ts'
import { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import { isBridgeSuperseded, registerRelayFeature } from './features.ts'
import type { CorePush, PushCounts } from './push.ts'
import { forgetTook, pushRetryMs } from './push-took.ts'
import type { Store } from './store.ts'

/** The bridge counts as gone after this long (the hub's SESSION_STOPPED_AFTER_MS). */
export const BRIDGE_GONE_MS = 5 * 60_000
export const HEALTH_POLL_MS = 15_000

const STATE_KEY = 'health_watch'
const BEAT_KEY = 'health_beat'
const BEAT_AT_KEY = 'health_beat_at'

/** How long the bridge must stay connected before an outage counts as over. */
const BACK_STABLE_MS = 2 * 60_000
type Alert = 'session_stopped' | 'mod_quiet' | 'mac_back' | 'disk_low'
type Retry = Partial<Record<Alert, { tries: number; at: number }>>

type Persisted = {
  /** When the last `session_stopped` went out (the min-gap rule). */
  last_mac_alert_at: number | null
  /** This outage has been dealt with (pushed or suppressed by the gap): no second look. */
  down_handled: boolean
  /** What the owner's phone last heard from us: "stopped" (down) or "back" (up). A "back" is owed while it says down. */
  heard: 'down' | 'up' | null
  /** `mod_quiet` went out in this quiet spell. */
  mod_notified: boolean
  /** `disk_low` went out in this episode; cleared only when free space is back above DISK_RECOVERED_BYTES. */
  disk_notified: boolean
  /** Alerts that were refused: how often so far, and when the next try may go. */
  retry: Retry
}
const FRESH: Persisted = {
  last_mac_alert_at: null,
  down_handled: false,
  heard: null,
  mod_notified: false,
  disk_notified: false,
  retry: {},
}

/** A beat gap longer than this means the bridge reconnected in between (it beats every 60 s). */
const BEAT_GAP_MS = 90_000

export type HealthDeps = {
  store: Store
  clock: Clock
  log: Logger
  env: RelayEnv
  bus: Pick<Bus, 'bridgeOnline' | 'onBridgeFrame'>
  /** The app connections that read the whole features list, and those that do not (counts only). */
  appWidth?: () => { wide: number; narrow: number }
  push: CorePush
  config: () => AgentConfigT | null
  /** The volume is nearly full (core/volume.ts `storageProblem`): `storage_full`. */
  storageLow: () => boolean
}

export class HealthWatch {
  private st: Persisted
  private timer: unknown = null
  private stopped = true
  private readonly upSince: number
  /** A beat has arrived since the bridge last connected (an old stored beat says nothing about now). */
  private beatLive = false
  /** When the first beat of this bridge connection arrived: a mod quiet spell never counts from before it. */
  private beatLiveAt: number | null = null
  private lastBeatAt: number | null = null
  private wasOnline: boolean
  /** When this bridge connection was first seen; it says something only while the bridge is online. */
  private onlineSince: number

  constructor(private d: HealthDeps) {
    this.upSince = d.clock.now()
    this.st = this.load()
    this.wasOnline = d.bus.bridgeOnline()
    this.onlineSince = this.upSince
  }

  start(): void {
    this.stopped = false
    registerRelayFeature(HEALTH_FEATURE)
    this.d.bus.onBridgeFrame('health.beat', (frame) => {
      const at = this.d.clock.now()
      this.d.store.setState(BEAT_AT_KEY, String(at))
      if (!this.beatLive || this.lastBeatAt === null || at - this.lastBeatAt > BEAT_GAP_MS) this.beatLiveAt = at
      this.lastBeatAt = at
      this.beatLive = true
      // the hub keeps the beat itself (V2.3 rule 1); this keeps a copy that is always parsed
      this.d.store.setState(BEAT_KEY, JSON.stringify(frame.beat))
    })
    this.arm()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) this.d.clock.clearTimeout(this.timer)
    this.timer = null
  }

  // ---- watchdog ---------------------------------------------------------------------------------------------------

  private arm(): void {
    if (this.stopped) return
    this.timer = this.d.clock.setTimeout(() => {
      this.timer = null
      try {
        this.tick()
      } catch (e) {
        this.d.log.error({ err: e instanceof Error ? e.name : 'error' }, 'health tick failed')
      }
      this.arm()
    }, HEALTH_POLL_MS)
  }

  private quietNow(): boolean {
    const cfg = this.d.config() ?? DEFAULT_AGENT_CONFIG
    return isQuiet(new Date(this.d.clock.now()), cfg.quiet_window, cfg.timezone)
  }

  /**
   * Sends one alert whose flag the caller has just set. Refused (nobody's phone took it, nor ntfy): `undo` says how to take the
   * flag back, or null when it no longer applies, and the rule sends it again once `retry` is due. `answered` sees every answer.
   */
  private fire(
    template: Alert,
    undo: (st: Persisted) => Partial<Persisted> | null,
    answered?: (res: PushCounts) => void,
  ): void {
    const event = `health:${template}`
    if (!this.st.retry[template]) forgetTook(this.d.store, event) // a new one, not a try again: every device is told
    void this.d.push
      .notifyCounted({ template }, { fromHealth: true, events: [event] })
      .then((res) => {
        this.st = this.load()
        if (res) answered?.(res)
        if (!needsYouRefused(res) || res?.ntfy === true) return this.settled(template)
        const back = undo(this.st)
        const tries = (this.st.retry[template]?.tries ?? 0) + 1
        if (!back) return this.settled(template)
        // a device that took it is not rung again (push-took.ts), so this goes on until a phone has it or its condition is over
        this.update({
          ...back,
          retry: { ...this.st.retry, [template]: { tries, at: this.d.clock.now() + pushRetryMs(tries) } },
        })
      })
      .catch((e) => this.d.log.error({ err: e instanceof Error ? e.name : 'error', template }, 'health push failed'))
  }
  /** Told, given up, or its condition is over: the next one starts counting again. */
  private settled(template: Alert): void {
    if (!this.st.retry[template]) return
    const { [template]: _, ...retry } = this.st.retry
    this.update({ retry })
  }
  private due(template: Alert): boolean {
    return this.d.clock.now() >= (this.st.retry[template]?.at ?? 0)
  }

  /** Bridge gone: its beat is no longer live. Also run by status(), so the app never reads a dead process's beat between ticks. */
  private noteOnline(): boolean {
    const online = this.d.bus.bridgeOnline()
    if (online && !this.wasOnline) this.onlineSince = this.d.clock.now()
    if (!online && this.wasOnline) {
      this.beatLive = false
      this.beatLiveAt = null
    }
    this.wasOnline = online
    return online
  }

  /** One look at the world. Public so a test (or a future event hook) can force an immediate evaluation. */
  tick(): void {
    const now = this.d.clock.now()
    // another instance on the same store may have moved the flags: always start from what the store says
    this.st = this.load()
    const online = this.noteOnline()
    const quiet = this.quietNow()
    if (online) {
      // Only a connection that lasts ends the outage: a bridge that comes up and dies within seconds, over and over, must not
      // tell the owner "back" (nor "stopped" once more) each time while the Mac is really gone.
      if (now - this.onlineSince >= BACK_STABLE_MS) {
        if (this.st.down_handled) this.update({ down_handled: false })
        this.settled('session_stopped')
        // The phone last heard "stopped": a "back" is owed. It is held through the quiet window and survives blips and
        // redeploys; it is only superseded by a new "stopped" going out (which sets `heard` to down again anyway).
        if (this.st.heard === 'down' && !quiet && this.due('mac_back')) {
          this.update({ heard: 'up' })
          this.fire('mac_back', (st) => (st.heard === 'up' ? { heard: 'down' } : null))
        }
      }
      this.modRule(now, quiet)
      this.diskRule(quiet)
      return
    }
    const downSince = this.downSince()
    if (downSince === null || this.st.down_handled || now - downSince < BRIDGE_GONE_MS) return
    if (quiet) return // held: re-evaluated on every poll, so it goes out only if the Mac is still gone when the window ends
    const gapMs = this.d.env.MAC_ALERT_MIN_GAP_MIN * 60_000
    const last = this.st.last_mac_alert_at
    // inside the gap: wait. A short outage ends before the gap does (silent); a long one is alerted when the gap runs out.
    // An alert of this same outage that the phone refused is not held up by its own gap.
    if (last !== null && now - last < gapMs && !this.st.retry.session_stopped) return
    if (!this.due('session_stopped')) return
    this.update({ down_handled: true, last_mac_alert_at: now })
    this.settled('mac_back')
    this.fire(
      'session_stopped',
      (st) => (st.down_handled ? { down_handled: false } : null), // not when the Mac came back meanwhile
      (res) => {
        // "heard down" only once a push may have reached the owner: a "Mac is back" for an outage the owner was never told about
        // is noise (bug hunt R15). A send was accepted, or ran out of time (the service may well have delivered it), or ntfy took it.
        if (res.ok > 0 || (res.timedOut ?? 0) > 0 || res.ntfy === true) this.update({ heard: 'down' })
        // nobody got it: the gap between two alerts does not count it
        else if (this.st.last_mac_alert_at === now) this.update({ last_mac_alert_at: last })
      },
    )
  }

  private modRule(now: number, quiet: boolean): void {
    const m = this.modQuiet(now)
    if (!m) {
      if (this.st.mod_notified && this.beatLive) this.update({ mod_notified: false })
      if (this.beatLive) this.settled('mod_quiet')
      return
    }
    if (this.st.mod_notified || quiet || !this.due('mod_quiet')) return
    this.update({ mod_notified: true })
    this.fire('mod_quiet', (st) => (st.mod_notified ? { mod_notified: false } : null))
  }

  /**
   * The Mac's disk is nearly full: one push per episode. Only a beat from THIS bridge connection counts (an old stored one
   * says nothing about now), the quiet window holds it (re-checked every poll, so it goes out at the window's end if it
   * still holds), and the episode ends only when free space is back above DISK_RECOVERED_BYTES, so a disk hovering at the
   * line cannot push twice. A bridge too old to report free space never raises it.
   */
  private diskRule(quiet: boolean): void {
    const free = this.lastBeat()?.disk_free_bytes
    if (!this.beatLive || free === undefined) return
    if (free >= DISK_RECOVERED_BYTES) {
      if (this.st.disk_notified) this.update({ disk_notified: false })
      this.settled('disk_low')
      return
    }
    if (free >= DISK_LOW_BYTES || this.st.disk_notified || quiet || !this.due('disk_low')) return
    this.update({ disk_notified: true })
    this.fire('disk_low', (st) => (st.disk_notified ? { disk_notified: false } : null))
  }

  /** Bridge online, a live beat, the mod expected and silent for longer than MOD_QUIET_MIN. */
  private modQuiet(now: number): boolean {
    const beat = this.lastBeat()
    if (!beat || !this.beatLive || !beat.mod.expected || beat.mod.state === 'alive') return false
    // the quiet spell counts from the mod's last sync OR the first beat of this connection, whichever is later: a Mac that
    // slept, or a bridge that restarted, has not had MOD_QUIET_MIN minutes of silence yet
    const heard = beat.mod.last_seen ? Date.parse(beat.mod.last_seen) : null
    const since = Math.max(heard ?? 0, this.beatLiveAt ?? this.beatAt() ?? 0)
    return since > 0 && now - since > this.d.env.MOD_QUIET_MIN * 60_000
  }

  /**
   * When the bridge went away. Never earlier than this process' start: a redeploy stops the hub before it can write the
   * close time, and the bridge needs its reconnect backoff to come back. The bridge gets BRIDGE_GONE_MS from our start.
   */
  private downSince(): number | null {
    const v = this.rawDownSince()
    return v === null ? null : Math.max(v, this.upSince)
  }
  private rawDownSince(): number | null {
    const v = bridgeSeenAt(this.d.store)
    return v > 0 ? v : null
  }

  // ---- state ------------------------------------------------------------------------------------------------------

  private load(): Persisted {
    try {
      const v = JSON.parse(this.d.store.getState(STATE_KEY) ?? 'null') as Partial<Persisted> | null
      return {
        last_mac_alert_at: typeof v?.last_mac_alert_at === 'number' ? v.last_mac_alert_at : null,
        down_handled: v?.down_handled === true,
        heard:
          v?.heard === 'down' || v?.heard === 'up'
            ? v.heard
            : (v as { down_pushed?: boolean } | null)?.down_pushed
              ? 'down'
              : null,
        mod_notified: v?.mod_notified === true,
        disk_notified: v?.disk_notified === true,
        retry: typeof v?.retry === 'object' && v.retry !== null ? v.retry : {},
      }
    } catch {
      return { ...FRESH }
    }
  }

  private update(patch: Partial<Persisted>): void {
    this.st = { ...this.st, ...patch }
    this.d.store.setState(STATE_KEY, JSON.stringify(this.st))
  }

  private lastBeat(): HealthBeatT | null {
    try {
      const p = HealthBeat.safeParse(JSON.parse(this.d.store.getState(BEAT_KEY) ?? 'null'))
      return p.success ? p.data : null
    } catch {
      return null
    }
  }
  private beatAt(): number | null {
    const v = Number(this.d.store.getState(BEAT_AT_KEY) ?? 0)
    return v > 0 ? v : null
  }

  // ---- GET /api/status --------------------------------------------------------------------------------------------

  status(): HealthStatusT {
    const now = this.d.clock.now()
    const online = this.noteOnline()
    const subs = this.d.store.listSubs(() => {}).length
    const ntfy = this.d.push.hasNtfy
    const out = this.d.push.outcome()
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString())
    const relayProblems: RelayProblemT[] = []
    if (this.d.storageLow()) relayProblems.push('storage_full')
    if (subs === 0 && !ntfy && !this.d.push.hasApnsPath) relayProblems.push('no_alert_path')
    const beat = this.lastBeat()
    // clamped to this process' start, as the watchdog reads it: right after a redeploy the bridge is only waiting out its
    // backoff, not offline since its last hello before the deploy (bug hunt R7)
    const downSince = online ? null : this.downSince()
    const macProblems: MacProblemT[] = []
    if (!online && downSince !== null && now - downSince > BRIDGE_GONE_MS) macProblems.push('bridge_offline')
    if (online && this.modQuiet(now)) macProblems.push('mod_quiet')
    // A refusal counts only if it came after the bridge went away: a stray bad hello while the real bridge was online must
    // not show up later as "the server turned away its key" the first time the Mac sleeps.
    const refusedAt = online ? null : bridgeAuthRefusedAt()
    const refused = refusedAt !== null && (downSince === null || refusedAt > downSince) ? refusedAt : null
    const modBase = beat?.mod ?? { state: 'absent' as const, last_seen: null, expected: false }
    const mod =
      online && (this.beatLive || beat === null)
        ? beat
          ? modBase
          : { state: 'unknown' as const, last_seen: null, expected: false }
        : { ...modBase, state: 'unknown' as const }
    return {
      at: new Date(now).toISOString(),
      relay_ok: relayProblems.length === 0,
      relay_problems: relayProblems,
      relay: {
        version: VERSION,
        ...(RELEASE ? { release: RELEASE } : {}),
        up_since: new Date(this.upSince).toISOString(),
      },
      mac_problems: macProblems,
      bridge: {
        online,
        last_seen: online ? new Date(now).toISOString() : iso(downSince),
        down_since: iso(downSince),
        ...(refused !== null ? { auth_refused_at: iso(refused) } : {}),
        ...(isBridgeSuperseded(this.d.store) ? { superseded: true } : {}),
        ...(this.lastBeat()?.bridge.version ? { version: this.lastBeat()?.bridge.version } : {}),
      },
      mod,
      ...(this.d.appWidth ? { apps: this.d.appWidth() } : {}),
      push: { subscriptions: subs, last_ok_at: iso(out.last_ok_at), last_error_at: iso(out.last_error_at) },
      ntfy,
      limits: {
        buffer_days: this.d.env.BUFFER_DAYS,
        upload_max_mb: this.d.env.MEDIA_MAX_MB,
      },
      ...(beat
        ? {
            beat: {
              mod: beat.mod,
              tts: beat.tts,
              ...(beat.tts_engine ? { tts_engine: beat.tts_engine } : {}),
              sqlite: beat.sqlite,
              ...(beat.disk_free_bytes !== undefined ? { disk_free_bytes: beat.disk_free_bytes } : {}),
              // only from a beat on this bridge connection: the previous process's answer says nothing about the running session
              ...(beat.permission_relay_declared !== undefined && this.beatLive
                ? { permission_relay_declared: beat.permission_relay_declared }
                : {}),
              ...(beat.account ? { account: beat.account } : {}),
              ...(beat.claude_install ? { claude_install: beat.claude_install } : {}),
              ...(beat.mac_update ? { mac_update: beat.mac_update } : {}),
              ...(beat.search ? { search: beat.search } : {}),
              ...(beat.memory ? { memory: beat.memory } : {}),
            },
          }
        : {}),
    }
  }
}
