// When the MAIN session's agent stops, the main thread gets ONE plain line saying why. The same reading as a thread session's (stop-reason.ts
// classifyStop, the same rules and the same kv keys, stop-watch.ts stopKey), on Main's transcript, and a line only: no card (Main has no
// Retry or Clear session here).
//
// Which session is Main (main-stop-wiring.ts): the mod's live state first (ctx.mod.liveState(): the session id, busy and compacting, over the
// signed mod link; it works for a Main started with skip-permissions too). Only when the mod is not live, a record from Main's own permission
// hook, and then only a hook the socket's peer proves is under Main's claude (relay.ts), made by this claude and no other.
//
// Told: a refusal, an API error (not a signed-out one: Main's own sign-in path owns that), a question the agent put through AskUserQuestion
// (`ask`), a step with no result (stuck:tool: 30 min, an Agent or Task call 2 h) and the same call again and again (stuck:repeat).
// NOT told, on purpose:
//   - a question that is only the end of Main's terminal text (`text`): Main talks to the owner through `reply` and ends most turns on a
//     recap that may end in "?", so it would push on nearly every chat turn;
//   - a reply cut off (`cut`) and every `no_reply_*` tail. The mod does give Main's busy state and turn start and end, and `busy` is passed
//     to classifyStop, but telling those kinds needs a turn-ended rule of its own (a follow-up, docs/FOLLOWUPS.md).
// The Mac app's own stall alarm (MainWatch.swift) covers a request that stopped answering. Nothing here can tell whether the Mac is showing it:
// the kinds told here are not the ones it watches (a pending tool_use is never counted there), so they do not overlap.
// Once per stop: kv `stop_reason:<session>:<uuid>` is set BEFORE the post, so a second look or a restart never tells it again; a newer stop
// has its own uuid and is told on its own. Time is counted as stop-watch.ts counts it: only while the bridge was awake (the caller passes
// when the polls last resumed) and while nothing held the step: a permission card, or a prompt the relay declined (it waits at Main's
// terminal) while the transcript has not moved since, for 30 minutes at most, or a prompt the mod says is open.
import { statSync } from 'node:fs'
import type { Clock } from '../clock.ts'
import { lastConversationRecord, QUIET_MS } from './session-error-watch.ts'
import { classifyStop, STUCK_MS, type StopReason } from './stop-reason.ts'
import { readRun, stopKey } from './stop-watch.ts'
import { findTranscript, pathInProjects } from './worker-context.ts'

/** The stops that get a line for Main (the others are left out; see the header). */
export type MainLine = Exclude<StopReason, { kind: 'none' }>
/** Main's session, and the transcript path its hook gave (when it did). */
export type MainTarget = { session: string; path?: string }

export type MainStopDeps = {
  claudeDir: () => string | undefined
  clock: Pick<Clock, 'now'>
  /** Main's session now (main-stop-wiring.ts), or undefined when none is known. */
  target: () => MainTarget | undefined
  /** Main is in a turn or compacting (the mod says so): a repeat then needs the longer run. */
  busy: () => boolean
  /** When this bridge began watching (ms): older stops are history. */
  sinceMs: number
  seen: (key: string) => boolean
  mark: (key: string) => void
  claim?: (key: string) => boolean
  /** A permission card for Main waits on the owner now: the step is held, not stuck. */
  held: () => boolean
  /** When the relay last declined a Main prompt (ms): it waits at Main's terminal until the transcript moves. */
  declinedAt: () => number | undefined
  /** Has another path told the owner Main waits on him at or after `since` (a question card, the needs-you notice)? */
  toldElsewhere: (since: number) => boolean
  /** Posts the line in Main's thread; `last` is the transcript's last record then. Never throws. */
  post: (line: MainLine, session: string, last: string | undefined) => Promise<void>
  warn?: (msg: string, f?: Record<string, unknown>) => void
}

/** Is this stop one Main gets a line for? */
function tellable(r: StopReason): r is MainLine {
  if (r.kind === 'refused') return true
  if (r.kind === 'question') return r.how === 'ask'
  if (r.kind === 'error') return r.error.kind !== 'auth'
  return r.kind === 'stuck' && (r.how === 'tool' || r.how === 'repeat')
}

/** What an unchanged transcript said, and the quiet times (`from` up to `to`) for which it says the same. */
type Said = { reason: StopReason; busy: boolean; from: number; to: number }

export class MainStopWatch {
  private heldAt = Number.NEGATIVE_INFINITY
  private found: { session: string; path: string | undefined; at: number } | undefined
  private cache: { key: string; lines: string[]; said?: Said } | undefined
  /** The path last told as missing: one warning for it, not one per poll. */
  private missing: string | undefined

  constructor(private readonly d: MainStopDeps) {}

  /** The poll: `awakeSince` is when the bridge's polls last resumed after a gap (StopWatch.awakeFrom). Never throws. */
  tick(awakeSince: number): void {
    try {
      this.look(awakeSince)
    } catch (err) {
      this.d.warn?.('main stop check failed', { error: (err as Error).message })
    }
  }

  private look(awakeSince: number): void {
    const target = this.d.target()
    const claudeDir = this.d.claudeDir()
    if (!target || !claudeDir) return
    const path = this.pathOf(claudeDir, target)
    if (!path) return
    let st: { mtimeMs: number; size: number }
    try {
      st = statSync(path)
    } catch {
      // gone or moved: forget where it was, look for it again at the next poll, and say so once
      this.found = undefined
      this.cache = undefined
      if (this.missing !== path) {
        this.missing = path
        this.d.warn?.('main transcript not found', { session: target.session })
      }
      return
    }
    this.missing = undefined
    const now = this.d.clock.now()
    if (now - st.mtimeMs < QUIET_MS) return // a turn may still go on after the last record: the next poll
    const declined = this.d.declinedAt()
    // a declined prompt holds the step while the transcript has not moved since, but for STUCK_MS at most: the owner may have approved it
    // at the terminal and the tool hung, which writes nothing, or a subagent may have asked (its own file moves, Main's does not)
    const declinedHold = declined !== undefined && st.mtimeMs <= declined && now < declined + STUCK_MS
    if (this.d.held() || declinedHold) this.heldAt = now
    const from = Math.max(st.mtimeMs, this.heldAt, awakeSince)
    const key = `${path}:${st.mtimeMs}:${st.size}`
    if (this.cache?.key !== key) this.cache = { key, lines: readRun(path)?.lines ?? [] }
    const reason = this.reasonOf(this.cache, now - from, this.d.busy())
    if (!tellable(reason)) return
    const session = target.session
    const own = stopKey(session, reason.uuid)
    const run = reason.kind === 'stuck' ? (reason.uuids ?? []).map((u) => stopKey(session, u)) : []
    const newest = run[0]
    const carry = () => {
      if (newest && !this.d.seen(newest)) this.d.mark(newest)
    }
    if (this.d.seen(own) || run.some((k) => this.d.seen(k))) {
      carry()
      return
    }
    const at = reason.at ?? now
    if (this.d.claim) {
      if (!this.d.claim(own)) return
    } else this.d.mark(own)
    carry()
    if (at < this.d.sinceMs || this.d.toldElsewhere(at)) return
    const lastUuid = lastConversationRecord(this.cache.lines)?.uuid
    void this.d
      .post(reason, session, typeof lastUuid === 'string' ? lastUuid : undefined)
      .catch((err) => this.d.warn?.('main stop line not posted', { error: (err as Error).message }))
  }

  /** Reads the lines again only when the answer can be another one: the session's state changed, or a window ended. */
  private reasonOf(cache: { lines: string[]; said?: Said }, quietMs: number, busy: boolean): StopReason {
    const said = cache.said
    if (said && said.busy === busy && quietMs >= said.from && quietMs < said.to) return said.reason
    const reason = classifyStop(cache.lines, { quietMs, busy })
    const left = reason.kind === 'none' ? reason.recheckInMs : undefined
    const open = left !== undefined
    cache.said = {
      reason,
      busy,
      from: open ? Number.NEGATIVE_INFINITY : quietMs,
      to: open ? quietMs + left : Number.POSITIVE_INFINITY,
    }
    return reason
  }

  /** The transcript: the path Main's hook gave when it resolves under the Claude projects folder, else wherever the session id lives (looked for once a minute). */
  private pathOf(claudeDir: string, t: MainTarget): string | undefined {
    const named = t.path ? pathInProjects(claudeDir, t.path) : undefined
    if (named) return named
    const now = this.d.clock.now()
    const hit = this.found
    if (hit && hit.session === t.session && (hit.path || now - hit.at < 60_000)) return hit.path
    const path = findTranscript(claudeDir, t.session)
    this.found = { session: t.session, path, at: now }
    return path
  }
}
