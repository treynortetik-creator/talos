// The bridge's half of the health alarms. Every 60 s, and within 5 s of a change, the live
// bridge tells the relay what it is: version, whether the Talos mod is reporting, whether a TTS command is set, and
// whether this Mac's SQLite has FTS5, and how many bytes are free on its disk. The relay watchdog decides what is worth a push; this side only reports.
//
// No content, ever: no thread names, no paths (free space is a bare number), no text. A test pins the beat's keys.
//
// Mod liveness is read from the existing mod link (`ModLink.live`, MOD_LIVE_WINDOW_MS = 30 s) once a second, so the link
// itself stays untouched. `expected` = the mod synced at some point in the last 7 days (kv `mod_seen_at`, written at most
// once a minute): it survives a restart, which is what lets "quiet" and "never installed" be told apart.
// The mod lives in Claude Code's TUI pane; SDK Main has no pane, so while Main's runtime (the supervisor config, the same read
// readiness.ts makes) is sdk the mod is not expected at all: state 'absent', expected false, however recently it last synced.
// The config is read at each beat, so a flip back to the pane re-arms "quiet" at once.
import { lstatSync, readFileSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  DISK_LOW_BYTES,
  type Frame,
  type HealthBeatT,
  type MacUpdateBeatT,
  type MainStateT,
  mainBeatOf,
  newUlid,
} from '@talos-app/protocol'
import { readInstallStatus } from '../claude-install-status.ts'
import { companyRule } from '../company-rules.ts'
import type { BridgeContext } from '../context.ts'
import { agentDirFromEnv } from '../last-good.ts'
import { macFollowsPublic, macStuckOn, macUpdateBeat, macUpdateOnItsWay, noteMacAwake } from '../mac-update.ts'
import { mediaByAge } from '../media-retention.ts'
import { type AccountProblemCode, accountSentence } from '../sdk-thread/checks.ts'
import { probeFts5 } from '../search/schema.ts'
import { readSupervisorConfig } from '../supervisor/main-config.ts'
import { MAIN_ACCOUNT_FILE, MAIN_STATE_FILE } from '../supervisor/main-state.ts'
import type { HealthService } from '../v2-seams.ts'
import { BRIDGE_VERSION } from '../version.ts'

export const BEAT_EVERY_MS = 60_000
/** How often the beat is rebuilt and compared. Nothing in it is waited for: the phone reads it every 30 s, and a change goes out at the next look. */
export const POLL_MS = 5_000
/** A company's rules for the health display are looked at this often while none is set; while one is, every `BEAT_EVERY_MS`, so a lifted rule goes soon. The check before a session starts is its own and stays. */
export const RULES_EVERY_MS = 15 * 60_000
export const MOD_SEEN_KEY = 'mod_seen_at'
const MOD_EXPECTED_MS = 7 * 24 * 3600_000
const KV_WRITE_EVERY_MS = 60_000

/** A newer public release of the Mac app is looked for this often: the phone only speaks up after a week. */
const RELEASE_LOOK_EVERY_MS = 6 * 3600_000
/** The time awake is written down this often. */
const AWAKE_NOTE_MS = 10 * 60_000

/** Free disk is read at most this often: it is a syscall, and the beat only needs it to the minute. */
const DISK_READ_EVERY_MS = 30_000
/**
 * The supervisor rewrites run/main-state every second while it runs and leaves it when it stops: older than this, it says
 * nothing about now (Hestia, main-first-start).
 */
export const MAIN_STATE_FRESH_MS = 15_000

/**
 * Free bytes the bridge's volume has for an ordinary process (`bavail`, not `bfree`), or null when it cannot be read. A
 * number only: the path it was read from never leaves this function.
 */
export function readFreeBytes(path: string, statfs: typeof statfsSync = statfsSync): number | null {
  try {
    const s = statfs(path)
    const free = Number(s.bavail) * Number(s.bsize)
    return Number.isSafeInteger(free) && free >= 0 ? free : null
  } catch {
    return null
  }
}

export class HealthMonitor implements HealthService {
  readonly available = true
  private timer: unknown = null
  private stopped = true
  private readonly startedAt: number
  private lastModSeen: number | null = null
  private lastKvWrite = Number.NEGATIVE_INFINITY
  private kvSeen: { at: number; seen: number | null } | null = null
  private lastSentAt = Number.NEGATIVE_INFINITY
  private lastKey = ''
  private fts5: boolean | null = null
  /** The company rule found at the last look, and when that look was (none yet: due at once). */
  private rule: string | null = null
  private ruleAt = Number.NEGATIVE_INFINITY
  /** The version this Mac has been stuck on for a week, and when that was looked at. */
  private stuckOn: string | null = null
  private releaseAt = Number.NEGATIVE_INFINITY
  /** Counted in polls: they stop while the Mac sleeps. */
  private awakeMs = 0
  private disk: { at: number; free: number | null } | null = null

  constructor(
    private readonly ctx: BridgeContext,
    private readonly dep: {
      connected: () => boolean
      freeBytes?: () => number | null
    },
  ) {
    this.startedAt = ctx.clock.now()
  }

  start(): void {
    this.stopped = false
    this.askRuleCheck()
    this.arm()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.ctx.clock.clearTimeout(this.timer)
    this.timer = null
  }

  /** The relay socket just became ready: tell it who we are at once. */
  onReady(): void {
    if (this.stopped) return
    this.observeMod()
    this.askRuleCheck()
    this.send()
  }

  /** The company rules, looked at now (at start, and when the relay comes up): the next look after that is `RULES_EVERY_MS` away. */
  askRuleCheck(): void {
    this.ruleAt = Number.NEGATIVE_INFINITY
    this.lookAtRules()
  }

  private arm(): void {
    if (this.stopped) return
    this.timer = this.ctx.clock.setTimeout(() => {
      this.timer = null
      try {
        this.tick()
      } catch (e) {
        this.ctx.log.warn('health tick failed', { error: (e as Error).message })
      }
      this.arm()
    }, POLL_MS)
  }

  private tick(): void {
    this.observeMod()
    this.lookAtRules()
    this.lookForRelease()
    if (!this.dep.connected()) {
      this.lastKey = '' // a reconnect starts with a fresh beat (onReady), whatever changed meanwhile
      return
    }
    const beat = this.build()
    const changed = this.keyOf(beat) !== this.lastKey
    if (changed || this.ctx.clock.now() - this.lastSentAt >= BEAT_EVERY_MS) this.send(beat)
  }

  /** Records that the mod is alive right now, and (rarely) persists that it has ever been. */
  private observeMod(): void {
    const now = this.ctx.clock.now()
    if (!this.ctx.mod.live) return
    this.lastModSeen = now
    if (now - this.lastKvWrite >= KV_WRITE_EVERY_MS) {
      this.lastKvWrite = now
      try {
        this.ctx.store.kvSet(MOD_SEEN_KEY, new Date(now).toISOString())
      } catch {
        // a locked store must not stop the beat
      }
    }
  }

  /** True when the supervisor config says Main runs on the SDK (no pane, so no mod). Unreadable config: not SDK. */
  private mainIsSdk(): boolean {
    try {
      const c = readSupervisorConfig(this.ctx.env.home, this.ctx.env.userHome, undefined, () => {})
      return !('error' in c) && c.runtime === 'sdk'
    } catch {
      return false
    }
  }

  /** Read at most once a minute, as often as it is ever written; what this process saw itself (`lastModSeen`) goes before it. */
  private seenFromKv(): number | null {
    const now = this.ctx.clock.now()
    if (this.kvSeen && Math.abs(now - this.kvSeen.at) < KV_WRITE_EVERY_MS) return this.kvSeen.seen
    const v = this.ctx.store.kvGet(MOD_SEEN_KEY)
    const t = v ? Date.parse(v) : Number.NaN
    this.kvSeen = { at: now, seen: Number.isFinite(t) ? t : null }
    return this.kvSeen.seen
  }

  /** A company's rules can change while Talos runs: looked at again every `RULES_EVERY_MS` (every minute while one is shown). */
  private lookAtRules(): void {
    const now = this.ctx.clock.now()
    if (now - this.ruleAt < (this.rule ? BEAT_EVERY_MS : RULES_EVERY_MS)) return
    this.ruleAt = now
    void companyRule({
      env: process.env,
      cwd: agentDirFromEnv(process.env) ?? this.ctx.env.home,
      how: { via: 'inside' }, // this bridge runs, so no rule keeps it out
    })
      .then((rule) => {
        this.rule = rule
      })
      .catch(() => {})
  }

  private lookForRelease(): void {
    const { clock, env, store } = this.ctx
    this.awakeMs += POLL_MS
    if (this.awakeMs >= AWAKE_NOTE_MS) {
      noteMacAwake(store, this.awakeMs)
      this.awakeMs = 0
    }
    if (clock.now() - this.releaseAt < RELEASE_LOOK_EVERY_MS) return
    this.releaseAt = clock.now()
    void macStuckOn({ home: this.ctx.paths.home, userHome: env.userHome, now: clock.now, store })
      .then((v) => {
        this.stuckOn = v
      })
      .catch(() => {})
  }

  /** `behind` goes the moment the Mac says it runs another version or an update is on its way, or its owner switches automatic updates off. */
  private macField(): { mac_update?: MacUpdateBeatT } {
    const { clock, env, paths, store } = this.ctx
    const mac = macUpdateBeat(paths.home, clock.now())
    if (!mac) return {}
    const stuck = mac.installed === this.stuckOn && macFollowsPublic(env.userHome)
    const behind = stuck && !macUpdateOnItsWay(mac, clock.now(), store)
    return { mac_update: behind ? { ...mac, behind } : mac }
  }

  /** Free bytes, read at most every 30 s (null = unreadable: the field is then left out, never guessed). */
  private freeBytes(): number | null {
    const now = this.ctx.clock.now()
    if (this.disk && now - this.disk.at < DISK_READ_EVERY_MS) return this.disk.free
    const free = this.dep.freeBytes ? this.dep.freeBytes() : readFreeBytes(this.ctx.paths.home)
    this.disk = { at: now, free }
    return free
  }

  build(): HealthBeatT {
    const now = this.ctx.clock.now()
    const iso = (t: number) => new Date(t).toISOString()
    const kv = this.seenFromKv()
    const seen = this.lastModSeen ?? kv
    const live = this.ctx.mod.live
    const expected = live || (seen !== null && now - seen <= MOD_EXPECTED_MS && !this.mainIsSdk())
    if (this.fts5 === null) this.fts5 = this.ctx.search ? this.ctx.search.available : probeFts5(this.ctx.store.db)
    // a Mac always reads aloud (the built-in voice is the last step); no engine means no command on a computer without one
    const ttsEngine = this.ctx.speak?.engine?.() ?? (this.ctx.env.ttsCmd?.length ? 'command' : null)
    const free = this.freeBytes()
    const byAge = mediaByAge(this.ctx)
    return {
      bridge: { version: BRIDGE_VERSION.slice(0, 40), started_at: iso(this.startedAt) },
      mod: {
        state: live ? 'alive' : expected ? 'quiet' : 'absent',
        last_seen: live ? iso(now) : expected && seen !== null ? iso(seen) : null,
        expected,
      },
      tts: ttsEngine !== null,
      ...(ttsEngine ? { tts_engine: ttsEngine } : {}),
      sqlite: { fts5: this.fts5 },
      ...(free !== null ? { disk_free_bytes: free } : {}),
      ...(byAge ? { media_by_age: byAge } : {}),
      ...this.macField(),
      ...this.relayDeclaredField(),
      ...this.mainField(),
      ...this.ruleOr(this.accountField()),
      ...this.claudeInstallField(),
    }
  }

  /**
   * The plan label and the refusal code SDK Main wrote to run/main-account at its last start (a Mac and a CLI Main write none), as a plain
   * small regular file, not from the future and not older than a week; anything else is left out. The file is write-denied to sessions,
   * and still only what Talos can vouch for goes out: the code becomes Talos's own sentence (an unknown code is dropped), and the label
   * must look like "Claude Max Subscription" (letters, digits, spaces). Never an email, an id or a link.
   */
  private accountField(): { account?: NonNullable<HealthBeatT['account']> } {
    try {
      const f = join(this.ctx.env.home, MAIN_ACCOUNT_FILE)
      const st = lstatSync(f)
      const age = Date.now() - st.mtimeMs
      if (!st.isFile() || st.size > 2048 || age > 7 * 24 * 3600_000 || age < -2_000) return {}
      const j = JSON.parse(readFileSync(f, 'utf8')) as { plan_label?: unknown; problem_code?: unknown }
      const label =
        typeof j.plan_label === 'string' && /^Claude [A-Za-z0-9 ]{1,80}$/.test(j.plan_label) ? j.plan_label : null
      const sentence =
        typeof j.problem_code === 'string' ? accountSentence(j.problem_code as AccountProblemCode) : undefined
      return { account: { plan_label: label, problem: typeof sentence === 'string' ? sentence : null } }
    } catch {
      return {}
    }
  }

  /** A company rule that stops Talos is shown in place of the account's own problem. */
  private ruleOr(own: { account?: NonNullable<HealthBeatT['account']> }) {
    return this.rule ? { account: { plan_label: own.account?.plan_label ?? null, problem: this.rule } } : own
  }

  /** The install of Claude the owner started here (run/claude-install.json): phase and reason, only while it is fresh. */
  private claudeInstallField(): { claude_install?: NonNullable<HealthBeatT['claude_install']> } {
    try {
      const s = readInstallStatus(this.ctx.env.home)
      return s ? { claude_install: { phase: s.phase, reason: s.reason } } : {}
    } catch {
      return {}
    }
  }

  /**
   * Main's state, one word, from the supervisor's run/main-state (Linux and Windows; a Mac writes none), only while the file
   * is fresh by the wall clock (it is the file's own time). Missing, stale, unreadable or unknown: left out.
   */
  private mainField(): { main?: MainStateT } {
    try {
      const f = join(this.ctx.env.home, MAIN_STATE_FILE)
      const st = statSync(f)
      const age = Date.now() - st.mtimeMs
      // a plain small file only (a FIFO would block the bridge), and fresh: not old, and not from the future (a clock that
      // stepped back after sleep would keep an old state fresh)
      if (!st.isFile() || st.size > 1024 || age > MAIN_STATE_FRESH_MS || age < -2_000) return {}
      const main = mainBeatOf(readFileSync(f, 'utf8'))
      return main ? { main } : {}
    } catch {
      return {}
    }
  }

  /** Whether this session declared the permission relay at start (see PermissionRelay.markDeclared); left out until known. */
  private relayDeclaredField(): { permission_relay_declared?: boolean } {
    const d = this.ctx.permission?.declared
    return d === undefined ? {} : { permission_relay_declared: d }
  }

  /**
   * What counts as a change: everything but the clock-like `last_seen` of a live mod and the exact free bytes (they move
   * every second and would turn the 60 s beat into a beat per tick). Crossing the low line IS a change, so it goes out
   * within a poll, not at the next minute.
   */
  private keyOf(b: HealthBeatT): string {
    const { disk_free_bytes: free, ...rest } = b
    return JSON.stringify({
      ...rest,
      mod: { ...b.mod, last_seen: b.mod.state === 'alive' ? 'now' : b.mod.last_seen },
      disk_low: free !== undefined && free < DISK_LOW_BYTES,
    })
  }

  private send(beat: HealthBeatT = this.build()): void {
    const frame = {
      v: 1 as const,
      id: newUlid(),
      ts: new Date(this.ctx.clock.now()).toISOString(),
      type: 'health.beat' as const,
      beat,
    }
    const sent = this.ctx.transport.sendEphemeral(frame as Frame)
    if (!sent) return
    this.lastSentAt = this.ctx.clock.now()
    this.lastKey = this.keyOf(beat)
  }
}
