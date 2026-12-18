// What a host does at a real turn end for the reply debt (#2058): look at what its session still owes, apply the one rule
// (reply-debt-decide.ts), write the result back, and give the session its one more pass when the rule says so. The SDK Main host and the
// SDK thread runner both call this; each only gathers its own facts (was it a real end, is something running, did the owner stop it).
import { join } from 'node:path'
import { readJsonFile } from './fsutil.ts'
import { WakeSeen } from './main-wake.ts'
import { withDebt } from './reply-debt.ts'
import { type Decision, decideAtTurnEnd, nudgeLine } from './reply-debt-decide.ts'
import type { SdkMessage } from './sdk-thread/port.ts'
import { MainTaskTracker } from './supervisor/main-task-tracker.ts'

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
  /** Types the line into the session as its own turn. False: it could not be (nothing is marked nudged then). */
  nudge: (line: string) => boolean
  audit?: (event: string, fields?: Record<string, string>) => void
}

export function debtAtTurnEnd(i: TurnEndInput): Decision['kind'] {
  const threads = threadsIn(i.home)
  return withDebt<Decision['kind']>(
    i.home,
    i.now,
    (d) =>
      d.atomically(() => {
        const owed = d.owed(i.session)
        const decision = decideAtTurnEnd({
          owed,
          real: i.real,
          asked: i.asked,
          ownerStopped: i.ownerStopped,
          archived: (t) => threads.get(t)?.archived === true,
          superseded: i.superseded,
          held: i.held,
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
        return decision.kind
      }),
    'none',
  )
}

type Audit = (event: string, fields?: Record<string, string>) => void
type EndResult = { subtype?: unknown; is_error?: unknown } | undefined

/** What SDK Main's host knows at a turn end (supervisor/main-sdk.ts); the gate asks, the host answers. */
export type MainDebtHost = {
  deps: () => { wallMs: () => number; audit: Audit }
  home: () => string
  asked: () => boolean
  held: () => boolean
  /** The host has a newer message queued, or is stopping (the gate adds the Mac's fresh wake file). */
  superseded: () => boolean
  nudge: (line: string) => boolean
}

/**
 * SDK Main's reply-debt state and steps, kept out of the host: whether the owner stopped the running turn, and whether a turn ended while a
 * sub-agent still ran (so the debt is looked at again once it is quiet).
 */
export class MainDebtGate {
  private stopped = false
  private waiting = false
  private readonly wakes = new WakeSeen()
  constructor(private readonly h: MainDebtHost) {}
  private get d() {
    return this.h.deps()
  }

  /** The owner pressed Stop: when a turn is running its result is not a turn that ended in silence. Returns what `then` returns. */
  interrupted<T>(busy: boolean, then: () => T): T {
    if (busy) this.stopped = true
    return then()
  }

  /**
   * A result came; `next` says whether the queued next turn is already running (so no debt step follows this result). The owner's Stop
   * ends with this result then: what the stopped turn read is given up and the flag is cleared, so it does not reach a later message.
   * Returns `next`.
   */
  stopEnded(next: boolean): boolean {
    if (next) this.h.asked() // a question of this turn is not one of the next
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

  /** A new run starts: what an earlier one read is the restart report's business, and the wake file as it stands is already known. */
  begin(home: string): void {
    this.wakes.start(home)
    withDebt(
      home,
      () => this.d.wallMs(),
      (r) => r.abandon('main'),
      undefined,
    )
  }

  /** A wake newer than the last one taken is there (`take` marks it taken): the Mac wrote a message since. */
  freshWake(home: string, take = false): boolean {
    return this.wakes.fresh(home, take)
  }

  /** A real turn ended (`result` is its result message), or the quiet check came back (undefined). */
  end(result: EndResult, failedLine: boolean): void {
    const stopped = this.stopped
    this.stopped = false
    const kind = debtAtTurnEnd({
      home: this.h.home(),
      now: () => this.d.wallMs(),
      session: 'main',
      real: result === undefined || (result.subtype === 'success' && result.is_error !== true && !failedLine),
      asked: this.h.asked(),
      ownerStopped: stopped,
      superseded: this.h.superseded() || this.freshWake(this.h.home()),
      held: this.h.held(),
      nudge: this.h.nudge,
      audit: this.d.audit,
    })
    this.waiting = kind === 'wait'
  }

  /** Called on the host tick: a turn that ended while a sub-agent ran is looked at again when nothing runs and no turn is open. */
  quiet(idle: boolean): void {
    if (!this.waiting || !idle || this.h.held()) return
    this.waiting = false
    this.end(undefined, false)
  }
}

/** What the SDK thread runner knows at a turn end (sdk-thread/runner.ts); `R` is its record of one thread. */
export type SdkDebtHost<R extends { id: string }> = {
  p: () => { homePaths: { home: string }; clock: { now: () => number }; audit: Audit }
  /** The result has no stop line of its own (it did not fail). */
  clean: (rec: R, m: SdkMessage) => boolean
  asked: (rec: R) => boolean
  /** A newer owner message waits, or a park, switch or drain takes the session. */
  superseded: (rec: R) => boolean
  /** Types the line as the session's own turn; false when the session cannot take it now. */
  nudge: (rec: R, text: string) => boolean
}

/** The SDK thread runner's reply-debt steps: it feeds every message of a session here, and asks at a turn end. */
export class SdkDebtGate<R extends { id: string }> {
  private readonly tasks = new WeakMap<R, MainTaskTracker>()
  private readonly raised = new WeakMap<R, boolean>()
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
  }

  /** The session's child ended: what it read is the restart report's business now. */
  abandon(rec: R): void {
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

  /** The turn ended: a foreground sub-agent cannot outlive it, and whatever else still runs holds the extra pass. */
  private ended(rec: R): boolean {
    const t = this.tracker(rec)
    t.turnEnded()
    return t.holdsCompletion()
  }

  /** A real turn ended with the session still running. True when the extra pass was typed (the session is in a turn again). */
  end(rec: R, m: SdkMessage, ownerStopped: boolean, unclaimed: boolean): boolean {
    const p = this.h.p()
    const result = m as { subtype?: unknown; is_error?: unknown }
    let typed = false
    debtAtTurnEnd({
      home: p.homePaths.home,
      now: () => p.clock.now(),
      session: rec.id,
      real: !unclaimed && result.subtype === 'success' && result.is_error !== true && this.h.clean(rec, m),
      asked: this.raised.get(rec) === true,
      ownerStopped,
      superseded: this.h.superseded(rec),
      held: this.ended(rec),
      nudge: (text) => (typed = this.h.nudge(rec, text)),
      audit: p.audit,
    })
    return typed
  }
}
