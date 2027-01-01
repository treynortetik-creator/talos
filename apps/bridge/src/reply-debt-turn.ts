// What a host does at a real turn end for the reply debt (#2058): look at what its session still owes, apply the one rule
// (reply-debt-decide.ts), write the result back, and give the session its one more pass when the rule says so. The SDK Main host and the
// SDK thread runner both call this; each only gathers its own facts (was it a real end, is something running, did the owner stop it).
import { join } from 'node:path'
import { readJsonFile } from './fsutil.ts'
import { markEnded, newestInbound, settleStopped } from './main-inbound.ts'
import { WakeSeen } from './main-wake.ts'
import { type Debt, withDebt } from './reply-debt.ts'
import { type Decision, decideAtTurnEnd, nudgeLine, reminderLine } from './reply-debt-decide.ts'
import type { Clock, SdkMessage } from './sdk-thread/port.ts'
import { PlanReminder } from './step-jobs/reminder.ts'
import { MainTaskTracker } from './supervisor/main-task-tracker.ts'

/** After a background job ended, the agent is told of it and answers in a turn of its own: this long is left for that turn to begin. */
export const JOB_END_GRACE_MS = 60_000

/**
 * A message that waits for a job this long after it was read gets one line that the work goes on, and the agent is reminded of it. That is
 * its extra pass: the job, which may never end (a dev server), holds the message no longer. A sub-agent still does; it ends by itself.
 */
export const STILL_AFTER_MS = 30 * 60_000

type ThreadRow = { id?: unknown; name?: unknown; archived?: unknown }

/** The threads of config.json by id: a name for the line, and whether the owner archived it. Unreadable: none, nothing is archived. */
export function threadsIn(home: string): Map<string, { name: string; archived: boolean }> {
  const out = new Map<string, { name: string; archived: boolean }>()
  const rows = readJsonFile<{ threads?: ThreadRow[] }>(join(home, 'config.json'))?.threads
  if (Array.isArray(rows))
    for (const t of rows)
      if (typeof t?.id === 'string')
        out.set(t.id, { name: typeof t.name === 'string' && t.name ? t.name : t.id, archived: t.archived === true })
  return out
}

export type TurnEndInput = {
  home: string
  now: () => number
  /** `main`, or the dedicated thread's id. */
  session: string
  /** A real end: a successful result that is not an empty lifecycle one and has no stop line of its own. */
  real: boolean
  /** An ask card was raised during the turn. */
  asked: boolean
  ownerStopped: boolean
  /** A newer owner message waits or starts the next turn, or a park or switch takes the session. */
  superseded: boolean
  /** A sub-agent or awaited task still runs. */
  held: boolean
  /** Until when a background task held a message read at `at` (MainTaskTracker.heldUntil). */
  heldUntil?: HeldUntil
  /** The messages an earlier end of this session left waiting for a task. */
  waited?: Waited
  /** Types the line into the session as its own turn. False: it could not be (nothing is marked nudged then). */
  nudge: (line: string) => boolean
  audit?: (event: string, fields?: Record<string, string>) => void
}

type HeldUntil = (at: number) => number | null
/** The messages a session waits with, by id, and when each was read. */
export type Waited = ReadonlyMap<string, number>
const NOTHING: Waited = new Map()

/** When a message read at `at` may be judged: once its task is over for JOB_END_GRACE_MS. Infinity: it still runs. 0: nothing held it. */
const judgedFrom = (heldUntil: HeldUntil, at: number): number => {
  const until = heldUntil(at)
  return until === null ? 0 : until + JOB_END_GRACE_MS
}
/** The first moment one of the waiting messages may be judged. */
const nextLook = (heldUntil: HeldUntil, waited: Waited): number =>
  Math.min(...[...waited.values()].map((at) => judgedFrom(heldUntil, at)))

/**
 * Once for each message that has waited long enough: the owner's "still working" line, and a reminder typed to the agent. Looked at only
 * while no turn is open, so the reminder never cuts into one; a job in the background is not touched by a turn. `held`: a sub-agent runs,
 * so the reminder is not the extra pass.
 */
class StillLines {
  private asked = new Set<string>()
  /** When the next message is due for it; Infinity: none. */
  next(waited: Waited): number {
    return Math.min(...[...waited].filter(([id]) => !this.asked.has(id)).map(([, at]) => at + STILL_AFTER_MS))
  }
  look(home: string, now: number, waited: Waited, held: boolean, type: (line: string) => boolean): void {
    if (now < this.next(waited)) return
    const ids = [...waited].filter(([, at]) => now >= at + STILL_AFTER_MS).map(([id]) => id)
    this.asked = new Set(ids)
    const first = withDebt(
      home,
      () => now,
      (d) => d.askStill(ids),
      [],
    )
    if (first.length === 0) return
    const mark = (state: 'nudged' | 'open') =>
      withDebt(
        home,
        () => now,
        (d) =>
          d.set(
            first.map((r) => r.message_id),
            state,
          ),
        undefined,
      )
    const threads = threadsIn(home)
    if (!held) mark('nudged')
    // after the write: the turn it starts may open the file itself
    if (!type(reminderLine(first, (t) => threads.get(t)?.name ?? t)) && !held) mark('open')
  }
}

/**
 * The same, and the messages that still wait for a task, which the host must look at again. A turn that failed or was superseded (`none`)
 * starts no wait, but does not end one that was there before it.
 */
function judgeTurnEnd(i: TurnEndInput): { kind: Decision['kind']; waiting: Waited } {
  const threads = threadsIn(i.home)
  const heldUntil = i.heldUntil ?? (() => null)
  const now = i.now() // once: what is held for the decision is held for the wait that follows it
  const holds = (d: Debt) => now < judgedFrom(heldUntil, d.at)
  // the agent was reminded of it (StillLines): judged now, though a job runs. One that has just ended still gets the time for its own turn
  const holdsStill = (d: Debt) => holds(d) && !(d.still && heldUntil(d.at) === Number.POSITIVE_INFINITY)
  const waited = i.waited ?? NOTHING
  return withDebt<{ kind: Decision['kind']; waiting: Waited }>(
    i.home,
    i.now,
    (d) =>
      d.atomically(() => {
        const owed = d.live(i.session) // no age limit here: the Mac may have slept in the middle of this turn (#2269)
        const decision = decideAtTurnEnd({
          owed,
          real: i.real,
          asked: i.asked,
          ownerStopped: i.ownerStopped,
          archived: (t) => threads.get(t)?.archived === true,
          superseded: i.superseded,
          held: i.held,
          holds: holdsStill,
        })
        switch (decision.kind) {
          case 'answered':
            d.set(decision.ids, 'answered')
            break
          case 'abandon':
            d.set(decision.ids, 'abandoned')
            i.audit?.('reply_debt_dropped', { session: i.session, count: String(decision.ids.length) })
            break
          case 'nudge': {
            const rows = owed.filter((r) => decision.ids.includes(r.message_id))
            // marked first: a crash between the mark and the line means no second nudge, never two
            d.set(decision.ids, 'nudged')
            if (i.nudge(nudgeLine(rows, (t) => threads.get(t)?.name ?? t)))
              i.audit?.('reply_debt_nudged', { session: i.session, count: String(rows.length) })
            else d.set(decision.ids, 'open')
            break
          }
          case 'row':
            d.set(decision.ids, 'due')
            i.audit?.('reply_debt_due', { session: i.session, count: String(decision.ids.length) })
            break
        }
        const { kind } = decision
        const wait = kind === 'wait' || kind === 'nudge' || kind === 'row' || (kind === 'none' && waited.size > 0)
        const judged = new Set('ids' in decision ? decision.ids : [])
        const waits = (r: Debt) => holds(r) && !judged.has(r.message_id) && threads.get(r.thread_id)?.archived !== true
        const rows = wait ? owed.filter(waits) : []
        const waiting = new Map(rows.map((r) => [r.message_id, r.at]))
        d.hold(i.session, new Set(waiting.keys()))
        return { kind, waiting }
      }),
    { kind: 'none', waiting: NOTHING },
  )
}

/** The turn is over for the reply debt too: no extra pass, nothing held, nothing newer. Then a plan left open is the next thing (step-jobs/reminder.ts). */
const settled = (
  kind: Decision['kind'],
  i: Pick<TurnEndInput, 'real' | 'ownerStopped' | 'superseded' | 'held'>,
): boolean => (kind === 'none' || kind === 'answered') && i.real && !i.ownerStopped && !i.superseded && !i.held

/** A turn starts in a session that was quiet: what an earlier turn or a dead session left there too long ago is given up. */
function dropLeftovers(home: string, now: () => number, session: string, heldUntil: HeldUntil): void {
  withDebt(home, now, (d) => void d.owed(session, heldUntil), undefined)
}

type Audit = (event: string, fields?: Record<string, string>) => void
type EndResult = { subtype?: unknown; is_error?: unknown } | undefined

/** What SDK Main's host knows at a turn end (supervisor/main-sdk.ts); the gate asks, the host answers. */
export type MainDebtHost = {
  deps: () => { wallMs: () => number; audit: Audit }
  home: () => string
  asked: () => boolean
  held: () => boolean
  heldUntil: HeldUntil
  /** The host has a newer message queued, or is stopping (the gate adds the Mac's fresh wake file). */
  superseded: () => boolean
  nudge: (line: string) => boolean
  /** The Stop is on record: the turn's own marker says so too, so that no start goes on with it. */
  stopNoted: () => void
}

/**
 * SDK Main's reply-debt state and steps, kept out of the host: whether the owner stopped the running turn, and whether a turn ended while a
 * sub-agent or a job still ran (so the debt is looked at again once it is quiet).
 */
export class MainDebtGate {
  private stopped = false
  /** The running turn: when it began, and the newest inbox row it was started to read (0: it was started for something else). */
  private turn = { since: 0, upTo: 0 }
  private from: number | undefined
  /** When a turn last failed or was stopped: a later good end, or a quiet check, says nothing about what was read until then. */
  private unfinished = 0
  private waiting = NOTHING
  /** The last turn left its messages to the next one (a newer message, a sub-agent, the extra pass), so none of them is a leftover. */
  private carried = false
  private readonly wakes = new WakeSeen()
  private readonly still = new StillLines()
  private readonly plans = new PlanReminder()
  constructor(private readonly h: MainDebtHost) {}
  private get d() {
    return this.h.deps()
  }

  /** The owner's Stop is on the turn whose result has not been judged yet. */
  get ownerStopped(): boolean {
    return this.stopped
  }

  /**
   * The owner pressed Stop: when a turn is running its result is not a turn that ended in silence, and its messages are done, on record
   * before anything can restart. Returns what `then` returns.
   */
  interrupted<T>(busy: boolean, then: () => T): T {
    if (busy) {
      this.stopped = true
      try {
        settleStopped(this.h.home(), this.turn.since, this.turn.upTo)
      } catch {
        this.d.audit('main_stop_not_settled') // the turn is stopped all the same; a restart may hand its message out again
      }
      this.h.stopNoted()
    }
    return then()
  }

  /** `reads`: the turn is started to read the inbox. */
  private began(reads: boolean, since = this.d.wallMs()): void {
    this.turn = { since, upTo: reads ? newestInbound(this.h.home()) : 0 }
  }

  /** The next turn goes on with one that a restart cut and that began at `since`: a Stop is for what that one had read too. */
  goesOn(since: number | undefined): void {
    this.from = since
  }

  /**
   * A result came; `next` says whether the queued next turn is already running (so no debt step follows this result). The owner's Stop
   * ends with this result then: what the stopped turn read is given up and the flag is cleared, so it does not reach a later message.
   * Returns `next`.
   */
  stopEnded(next: boolean): boolean {
    if (next) this.h.asked() // a question of this turn is not one of the next
    if (next) this.began(true, this.turn.since) // the queued line tells Main to read; what this turn left unanswered goes on with it
    if (next && this.stopped) {
      this.stopped = false
      const home = this.h.home()
      withDebt(
        home,
        () => this.d.wallMs(),
        (r) => r.abandon('main'),
        undefined,
      )
    }
    return next
  }

  /** A new run starts: what an earlier one read is the restart report's business (but see `startOver`), and the wake file as it stands is already known. */
  begin(home: string): void {
    this.stopped = false // a Stop whose turn ended with the last run
    this.from = undefined
    this.carried = false
    this.waiting = NOTHING
    this.wakes.start(home)
    withDebt(
      home,
      () => this.d.wallMs(),
      (r) => r.startOver('main'),
      undefined,
    )
  }

  /** A wake newer than the last one taken is there (`take` marks it taken): the Mac wrote a message since. */
  freshWake(home: string, take = false): boolean {
    return this.wakes.fresh(home, take)
  }

  /** A turn starts while none was running. Called before its message goes in, so all it can read is newer. */
  turnStarts(reads = false): void {
    const carried = this.carried
    this.began(reads, carried ? this.turn.since : this.from)
    this.from = undefined
    this.carried = false
    if (!carried) dropLeftovers(this.h.home(), () => this.d.wallMs(), 'main', this.h.heldUntil)
  }

  /** A real turn ended (`result` is its result message), or the quiet check came back (undefined). */
  end(result: EndResult, failedLine: boolean): void {
    const stopped = this.stopped
    this.stopped = false
    const real = result === undefined || (result.subtype === 'success' && result.is_error !== true && !failedLine)
    const superseded = this.h.superseded() || this.freshWake(this.h.home())
    this.carried = true // the extra pass is typed inside the step below, while its transaction holds the file
    const held = this.h.held()
    if (!real || stopped) this.unfinished = this.d.wallMs()
    // a helper that has just ended may still bring its result to a turn of its own: what was read for it is not over yet
    else if (!held && this.d.wallMs() >= judgedFrom(this.h.heldUntil, 0))
      try {
        markEnded(this.h.home(), Math.max(this.turn.since, this.unfinished + 1))
      } catch {
        this.d.audit('main_read_not_marked') // the next start is then told of it again
      }
    const { kind, waiting } = judgeTurnEnd({
      home: this.h.home(),
      now: () => this.d.wallMs(),
      session: 'main',
      real,
      asked: this.h.asked(),
      ownerStopped: stopped,
      superseded,
      held,
      heldUntil: this.h.heldUntil,
      waited: this.waiting,
      nudge: this.h.nudge,
      audit: this.d.audit,
    })
    this.waiting = waiting
    this.carried = kind === 'wait' || waiting.size > 0 || (real && superseded)
    this.plans.turnEnded(settled(kind, { real, ownerStopped: stopped, superseded, held }), {
      home: this.h.home(),
      session: 'main',
      runs: (since) => this.h.heldUntil(since) === Number.POSITIVE_INFINITY,
      type: this.h.nudge,
    })
  }

  /**
   * Called on the host tick: with no turn open, a message that waited for a sub-agent or a job is looked at again JOB_END_GRACE_MS after
   * that is over. Until then it may be time for the one line and the reminder (StillLines).
   */
  quiet(idle: boolean): void {
    if (this.waiting.size === 0 || !idle) return
    const at = nextLook(this.h.heldUntil, this.waiting)
    if (this.d.wallMs() >= at) this.end(undefined, false)
    else if (at === Number.POSITIVE_INFINITY)
      this.still.look(this.h.home(), this.d.wallMs(), this.waiting, this.h.held(), this.h.nudge)
  }
}

/** What the SDK thread runner knows at a turn end (sdk-thread/runner.ts); `R` is its record of one thread. */
export type SdkDebtHost<R extends { id: string; state: string }> = {
  p: () => { homePaths: { home: string }; clock: Clock; audit: Audit }
  /** The result has no stop line of its own (it did not fail). */
  clean: (rec: R, m: SdkMessage) => boolean
  asked: (rec: R) => boolean
  /** A newer owner message waits, or a park, switch or drain takes the session. */
  superseded: (rec: R) => boolean
  /** Types the line as the session's own turn; false when the session cannot take it now. */
  nudge: (rec: R, text: string) => boolean
}

/** The SDK thread runner's reply-debt steps: it feeds every message of a session here, and asks at a turn end. */
export class SdkDebtGate<R extends { id: string; state: string }> {
  private readonly tasks = new WeakMap<R, MainTaskTracker>()
  private readonly raised = new WeakMap<R, boolean>()
  /** The messages that wait for a task, and the timer to look at them again once that is over. */
  private readonly waits = new WeakMap<R, { waited: Waited; timer: unknown; still: StillLines }>()
  /** The session being judged: its extra pass may start a turn inside that step, whose transaction holds the file (a second write waits 5 s). */
  private judging: R | null = null
  private readonly plans = new WeakMap<R, PlanReminder>()
  constructor(private readonly h: SdkDebtHost<R>) {}

  private tracker(rec: R): MainTaskTracker {
    let t = this.tasks.get(rec)
    if (!t) {
      t = new MainTaskTracker(() => this.h.p().clock.now())
      this.tasks.set(rec, t)
    }
    return t
  }

  /** Every message of the session's stream: its sub-agents and tasks are known from them. */
  feed(rec: R, m: SdkMessage): void {
    this.tracker(rec).onMessage(m)
    // each turn's result takes the ask flag at once, so a question of a turn whose end ran no debt step never counts for a later one
    if (m.type === 'result' && m.parent_tool_use_id == null) this.raised.set(rec, this.h.asked(rec))
    if (m.type === 'system') this.plan(rec)
  }

  /** Sets the timer for the next look at what waits; while its task runs only the "still working" line is to come (the end comes through `feed`). */
  private plan(rec: R): void {
    const w = this.waits.get(rec)
    if (!w) return
    const { clock } = this.h.p()
    if (w.timer !== null) clock.clearTimeout(w.timer)
    const over = nextLook((t) => this.tracker(rec).heldUntil(t), w.waited)
    const at = Number.isFinite(over) ? over : w.still.next(w.waited)
    w.timer = Number.isFinite(at) ? clock.setTimeout(() => this.lookAgain(rec), Math.max(0, at - clock.now())) : null
  }

  private stopWaiting(rec: R): void {
    const w = this.waits.get(rec)
    if (w && w.timer !== null) this.h.p().clock.clearTimeout(w.timer)
    this.waits.delete(rec)
  }

  /** What a message waited for ended a while ago. A turn that is open now is judged at its own end. */
  private lookAgain(rec: R): void {
    const w = this.waits.get(rec)
    if (!w) return
    w.timer = null
    if (rec.state !== 'idle') return
    const { homePaths, clock } = this.h.p()
    const over = nextLook((t) => this.tracker(rec).heldUntil(t), w.waited)
    if (clock.now() >= over) {
      this.judge(rec, true, false, false)
      return
    }
    if (over === Number.POSITIVE_INFINITY)
      w.still.look(
        homePaths.home,
        clock.now(),
        w.waited,
        this.tracker(rec).holdsCompletion(),
        (line) => !this.h.superseded(rec) && this.h.nudge(rec, line),
      )
    this.plan(rec)
  }

  /** The session's child ended: what it read is the restart report's business now. */
  abandon(rec: R): void {
    this.stopWaiting(rec)
    this.tasks.delete(rec) // what its sub-agents were is unknown now; the next child starts with an empty list
    this.raised.delete(rec)
    const p = this.h.p()
    withDebt(
      p.homePaths.home,
      () => p.clock.now(),
      (d) => d.abandon(rec.id),
      undefined,
    )
  }

  /** A turn starts in a session that was not in one. Called before its message goes in, so all it can read is newer. */
  turnStarts(rec: R): void {
    const p = this.h.p()
    if (this.judging === rec || this.waits.has(rec)) return
    dropLeftovers(
      p.homePaths.home,
      () => p.clock.now(),
      rec.id,
      (at) => this.tracker(rec).heldUntil(at),
    )
  }

  /** A real turn ended with the session still running. True when the extra pass was typed (the session is in a turn again). */
  end(rec: R, m: SdkMessage, ownerStopped: boolean, unclaimed: boolean): boolean {
    const result = m as { subtype?: unknown; is_error?: unknown }
    const real = !unclaimed && result.subtype === 'success' && result.is_error !== true && this.h.clean(rec, m)
    return this.judge(rec, real, this.raised.get(rec) === true, ownerStopped)
  }

  private judge(rec: R, real: boolean, asked: boolean, ownerStopped: boolean): boolean {
    const p = this.h.p()
    // the turn ended: a foreground sub-agent cannot outlive it, and whatever else still runs holds the extra pass
    const tasks = this.tracker(rec)
    tasks.turnEnded()
    const waited = this.waits.get(rec)?.waited
    this.stopWaiting(rec)
    let typed = false
    const superseded = this.h.superseded(rec)
    const held = tasks.holdsCompletion()
    this.judging = rec
    const { kind, waiting } = judgeTurnEnd({
      home: p.homePaths.home,
      now: () => p.clock.now(),
      session: rec.id,
      real,
      asked,
      ownerStopped,
      superseded,
      held,
      heldUntil: (at) => tasks.heldUntil(at),
      waited,
      nudge: (text) => (typed = this.h.nudge(rec, text)),
      audit: p.audit,
    })
    this.judging = null
    if (kind === 'wait' || waiting.size > 0) {
      this.waits.set(rec, { waited: waiting, timer: null, still: new StillLines() })
      this.plan(rec)
    }
    const plans = this.plans.get(rec) ?? new PlanReminder()
    this.plans.set(rec, plans)
    const reminded = plans.turnEnded(settled(kind, { real, ownerStopped, superseded, held }), {
      home: p.homePaths.home,
      session: rec.id,
      runs: (since) => tasks.heldUntil(since) === Number.POSITIVE_INFINITY,
      type: (text) => this.h.nudge(rec, text),
    })
    return typed || reminded
  }
}
