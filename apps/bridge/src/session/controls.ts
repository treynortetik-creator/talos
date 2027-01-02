// Session controls (docs/CLAUDE-CODE.md C2.5, C4.1, C4.2, C4.4). A signed `session.control` from the app arrives here
// AFTER Inbound has checked the owner signature and the frame id. This class is the boundary the mod's threat model
// names: it applies checkSessionControl() against the bridge-held state and inventory BEFORE anything is queued for the
// mod, so nothing the mod reports can allow what the policy would refuse. Results are recorded (history.sqlite kv) before
// the frame is consumed, so a relay replay after a restart re-sends the stored result and never runs a control twice. A history
// kept aside takes those results with it, so `signedBeforeReset` refuses a control the owner signed before the reset.
import {
  argsWellFormed,
  checkControlFresh,
  checkSdkMainAgentStop,
  checkSessionControl,
  ErrorCode,
  type ErrorCodeT,
  effectiveModelList,
  type Frame,
  leadThreadFor,
  MODEL_SWITCH_TIMEOUT_MS,
  type ModControlResultT,
  type ModControlT,
  newUlid,
  type SessionInventoryT,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { noteForNextMessage } from '../done-note.ts'
import { sessionControlResultFrame } from '../frames-out.ts'
import { RESET_REFUSAL, signedBeforeReset } from '../history-recover.ts'
import { sdkMainState } from '../main-wake.ts'
import { say } from '../owner-words.ts'
import type { Debt } from '../reply-debt.ts'
import { noteTurnEnded } from '../router/update-resend.ts'
import {
  NOT_GOING_ON_LINE,
  OWNER_STOP_AGENT_TEXT,
  OWNER_STOP_LINE,
  STOPPED_ELSEWHERE_LINE,
  WAKE_STOPPED_AGENT_TEXT,
  WAKE_STOPPED_LINE,
} from '../sdk-thread/owner-stop.ts'
import { stepJobsOf } from '../step-jobs/service.ts'
import { stopMarkerKind } from '../supervisor/control-file.ts'
import { stopLimitWake } from '../wake-me/limit-reset.ts'
import { LiveReplyFeed } from './live-reply-feed.ts'
import { SdkMainAgents } from './sdk-main-agents.ts'
import { dispatchMainControl, isTaskStopAnswer, mainControlResult } from './sdk-main-control.ts'
import { MainInventoryFeed, typedCheckInventory } from './sdk-main-inventory.ts'
import { SDK_STOP_WORDS, sdkStop } from './sdk-stop.ts'
import { ThreadInventoryFeed } from './sdk-thread-inventory.ts'
import { offAfterRestart, sdkLeadFor, threadGone, typeCommand } from './typed-command.ts'

type Of<T extends Frame['type']> = Extract<Frame, { type: T }>

const NOT_GOING_ON = { ok: true, text: NOT_GOING_ON_LINE }

/**
 * The backstop for a mod that never answers. Compact waits on a summary model call and a clear sent mid-turn is queued
 * until the session is idle, so both may take minutes: a short backstop would drop the real result and invite a second tap
 * (review R3). Everything else answers inside the mod's own 15 s race.
 */
export const CONTROL_NO_ANSWER_MS = 300_000
export const QUICK_NO_ANSWER_MS = 45_000
const SLOW_ACTIONS = new Set(['compact', 'clear'])
const KEEP_RESULTS = 200
const INDEX_KEY = 'ctl:index'

/** `elsewhere`: for a Stop, what `owedElsewhere` found as it was pressed. */
type Pending = { timer: unknown; finish: () => void; action: string; thread: string; elsewhere?: Debt[] }

export class SessionControls {
  private mainPending: string | undefined
  private readonly pending = new Map<string, Pending>()
  private readonly mainInventory: MainInventoryFeed
  private readonly threadInventory: ThreadInventoryFeed
  private readonly liveReply: LiveReplyFeed
  private readonly mainAgents: SdkMainAgents

  /** When the owner's last Stop went to a session: a lead thread's, or '' for Main's. */
  private readonly stops = new Map<string, number>()

  constructor(private readonly ctx: BridgeContext) {
    this.mainAgents = new SdkMainAgents(ctx)
    this.mainInventory = new MainInventoryFeed(ctx)
    this.threadInventory = new ThreadInventoryFeed(ctx)
    this.liveReply = new LiveReplyFeed(ctx)
  }

  /** The relay's `ready.features`: what of Main's list is sent, and whether SDK threads' own `/` lists are sent (and judged), depends on it. */
  setRelayFeatures(features: readonly string[]): void {
    this.mainInventory.setRelayFeatures(features)
    this.threadInventory.setRelayFeatures(features)
    this.liveReply.setRelayFeatures(features)
  }

  /** The relay's `replay.request`: the `/` lists sent in these frames are not there (any more). */
  resendLists(ids: readonly string[]): void {
    this.mainInventory.resend(ids)
    this.threadInventory.resend(ids)
  }

  /** The relay's `reply.open`: the conversations open on a screen, whose reply is sent more often while it is written. */
  noteOpen(threads: readonly string[], whole: boolean): void {
    this.liveReply.setOpen(threads, whole)
  }

  replyChanged(owner: string) {
    this.liveReply.lookAt(owner)
  }

  /** A reply is being sent to `thread` (tools/send.ts): the live text of an earlier start is never shown after it (#1720). */
  noteReplySent(thread: string): void {
    this.liveReply.noteReplySent(thread)
  }

  /** The reply tool refused its call for `thread` (when it named one): the live text will not become a message. */
  noteReplyRefused(thread: string | undefined): void {
    this.liveReply.noteReplyRefused(thread)
  }

  /** Stops every backstop timer (Bridge.stop). A pending control stays unconsumed, so the relay replays it. */
  close(): void {
    this.liveReply.stop()
    for (const p of this.pending.values()) this.ctx.clock.clearTimeout(p.timer)
    this.pending.clear()
    this.mainPending = undefined
  }

  /**
   * `finish` consumes the frame; it runs once the result is recorded (at once for a refusal, later for a control the
   * mod runs). The caller must not mark the frame seen itself.
   */
  onControl(f: Of<'session.control'>, finish: () => void, raw: Record<string, unknown> = f): void {
    const { ctx } = this
    const stored = this.stored(f.control_id)
    if (stored) {
      this.send(this.fresh(stored))
      finish()
      return
    }
    // the history was reset after the owner signed this: whether it already ran is unknown, so it does not run
    if (signedBeforeReset(ctx.store, f.ts)) {
      this.record(f.control_id, RESET_REFUSAL)
      finish()
      return
    }
    // R5: dispatched before a restart and no result recorded. The mod may have run it: never hand it over again.
    if (!this.pending.has(f.control_id) && ctx.store.kvGet(`ctd:${f.control_id}`)) {
      const completed = mainControlResult(ctx.store.kvGet(`ctd:${f.control_id}`))
      const off = completed ? undefined : offAfterRestart(ctx, f, f.thread_id)
      this.record(
        f.control_id,
        completed ??
          off?.result ?? {
            ok: false,
            code: 'internal',
            text: 'The bridge restarted while this ran, so the outcome is unknown. Check the session before trying again.',
          },
      )
      if (completed?.ok && f.action === 'stop') this.stopped(f.thread_id, 'main')
      finish()
      void off?.after?.()
      return
    }
    if (this.pending.has(f.control_id)) {
      finish() // a second frame for a control still running
      return
    }
    const sessionAction = f.action === 'stop' || f.action === 'compact'
    if (sessionAction && threadGone(ctx, f.thread_id)) {
      if (f.action === 'stop') this.holdJob(f.thread_id, f.thread_id, Date.parse(f.ts))
      this.record(f.control_id, { ok: false, code: 'worker_unavailable', text: 'That thread is gone or archived.' })
      finish()
      return
    }
    const sdkLead = sessionAction && sdkLeadFor(ctx, f.thread_id)
    // whatever comes of this Stop below (no turn, another turn, Main not there): the job is not carried on
    if (f.action === 'stop')
      this.holdJob(leadThreadFor(ctx.config.config, f.thread_id) ?? null, f.thread_id, Date.parse(f.ts))
    const elsewhere = f.action === 'stop' ? this.owedElsewhere(f) : []
    // Stop also means "don't go on after the limit": the waiting wake goes, and Stop then runs its normal way
    const dropped = f.action === 'stop' && this.dropLimitWake(f, sdkLead)
    const mainControl =
      (sessionAction || f.action === 'agent_stop') && ctx.env?.mainSdk && !leadThreadFor(ctx.config.config, f.thread_id)
    if (mainControl) {
      const refused = this.mainPending
        ? { ok: false, code: 'already_running', text: 'Main is handling another control.' }
        : (mainAgentStopRefusal(ctx, f) ?? dispatchMainControl(ctx, f, raw))
      if (refused) {
        const state = dropped ? sdkMainState(ctx.paths.home, ctx.clock.now())?.state : undefined
        this.record(f.control_id, state && !state.busy ? NOT_GOING_ON : refused)
        finish()
      } else {
        if (f.action === 'stop') this.stops.set('', ctx.clock.now())
        this.mainPending = f.control_id
        const timer = ctx.clock.setTimeout(() => {
          this.pollMain()
          if (this.mainPending === f.control_id)
            this.finishMain({
              control_id: f.control_id,
              ok: false,
              code: 'mac_offline',
              text: 'Main did not confirm the control.',
            })
        }, QUICK_NO_ANSWER_MS)
        this.pending.set(f.control_id, { timer, finish, action: f.action, thread: f.thread_id, elsewhere })
      }
      return
    }
    // `/compact` for an SDK thread has no mod to run it: it goes to the thread's runner as the typed line (typed-command.ts)
    if (f.action === 'compact' && sdkLead) {
      // the same freshness rule as every other control: an old or far-future tap never runs
      const fresh = checkControlFresh(f.ts, ctx.clock.now())
      if (!fresh.ok) {
        ctx.log.info('session control refused', { action: f.action, code: fresh.code })
        this.record(f.control_id, { ok: false, code: fresh.code, text: fresh.message })
        finish()
        return
      }
      if (!argsWellFormed(f.args)) {
        this.record(f.control_id, {
          ok: false,
          code: 'args_invalid',
          text: 'Arguments must be one line of up to 500 characters.',
        })
        finish()
        return
      }
      this.typed({ ...f, command: 'compact' }, finish)
      return
    }
    // An SDK thread's Stop has no mod to run it: the runner interrupts the turn that is running, and says the one stop line itself (sdk-stop.ts)
    if (f.action === 'stop' && sdkLead) {
      const out = sdkStop(ctx, { ...f, thread_id: sdkLead })
      this.record(f.control_id, dropped && out.result.text === SDK_STOP_WORDS.idle ? NOT_GOING_ON : out.result)
      if (out.asked) {
        this.stops.set(sdkLead, ctx.clock.now())
        this.stopped(sdkLead, 'sdk', elsewhere)
        this.noteStopLater(f.thread_id)
      }
      finish()
      return
    }
    // A typed built-in needs no mod, so it is judged against the last list the session sent, even a stale one.
    // The inventory is Main's (the mod is Main's): a thread with its own session has none, and the fixed list of built-ins stands in.
    const ownSession = f.action === 'type_command' && leadThreadFor(ctx.config.config, f.thread_id) !== undefined
    const threadList = () => {
      const lead = sdkLeadFor(ctx, f.thread_id)
      return lead ? this.threadInventory.listOf(lead) : undefined
    }
    const inventory =
      f.action === 'type_command'
        ? ownSession
          ? threadList() // an SDK thread's own list, rows as they are (skills too); any other own session keeps the fixed one
          : ctx.env?.mainSdk
            ? (typedCheckInventory(ctx) ?? builtinRowsOnly(ctx.mod.snapshot().inventory)) // SDK Main has no mod: its own session's list (sdk-main-inventory.ts) stands in, so a skill it lists is typed too; a mod list left from before lends built-ins, never a skill
            : ctx.mod.snapshot().inventory
        : ctx.mod.liveInventory()
    // Only an SDK session guards a typed skill itself: a tmux pane would type it blind
    const typesSkills =
      f.action === 'type_command' &&
      (ownSession ? sdkLeadFor(ctx, f.thread_id) !== undefined : ctx.env?.mainSdk === true)
    const modelValues = inventory?.models.map((m) => m.value)
    const verdict = checkSessionControl(
      {
        action: f.action,
        ts: f.ts,
        ...(f.turn_id !== undefined ? { turn_id: f.turn_id } : {}),
        ...(f.command !== undefined ? { command: f.command } : {}),
        ...(f.source !== undefined ? { source: f.source } : {}),
        ...(f.args !== undefined ? { args: f.args } : {}),
        ...(f.agent_id !== undefined ? { agent_id: f.agent_id } : {}),
      },
      {
        now: ctx.clock.now(),
        state: ctx.mod.liveState(),
        inventory,
        ...(typesSkills ? { typesSkills } : {}),
        // docs/SUBAGENTS.md: `agent_stop` passes only for a live, stoppable row of this session's held snapshot
        ...(f.action === 'agent_stop' ? { agents: ctx.mod.liveAgents() } : {}),
        allowedModels: effectiveModelList(
          ctx.config.config.session_models,
          modelValues?.length ? modelValues : undefined,
        ),
      },
    )
    if (!verdict.ok) {
      ctx.log.info('session control refused', { action: f.action, code: verdict.code })
      this.record(f.control_id, { ok: false, code: verdict.code, text: verdict.message })
      finish()
      return
    }
    if (f.action === 'type_command') {
      this.typed(f, finish)
      return
    }
    const control: ModControlT = {
      control_id: f.control_id,
      action: f.action,
      ...(f.turn_id !== undefined ? { turn_id: f.turn_id } : {}),
      ...(f.command !== undefined ? { command: f.command, source: 'builtin' as const } : {}),
      ...(f.args !== undefined ? { args: f.args } : {}),
      ...(f.agent_id !== undefined ? { agent_id: f.agent_id } : {}),
      ...(f.command === 'model'
        ? {
            // C4.4 step 2: pre-approves exactly this switch, once. The mod burns it on use and caps it at 15 s.
            model_ticket: {
              to_model: f.args ?? '',
              expires_at: new Date(ctx.clock.now() + MODEL_SWITCH_TIMEOUT_MS).toISOString(),
            },
          }
        : {}),
    }
    ctx.store.kvSet(`ctd:${f.control_id}`, '1') // dispatched (R5); cleared when a result is recorded
    if (!ctx.mod.enqueue(control)) {
      this.record(f.control_id, {
        ok: false,
        code: 'mac_offline',
        text: say({
          mac: 'The Mac is busy. Try again in a moment.',
          linux: 'This computer is busy. Try again in a moment.',
        }),
      })
      finish()
      return
    }
    if (f.action === 'stop') this.stops.set('', ctx.clock.now())
    const timer = ctx.clock.setTimeout(
      () => {
        if (!this.pending.delete(f.control_id)) return
        ctx.log.warn('session control: the mod did not answer', { action: f.action })
        this.record(f.control_id, {
          ok: false,
          code: 'mac_offline',
          text: say({ mac: 'The Mac did not answer.', linux: 'This computer did not answer.' }),
        })
        finish()
      },
      SLOW_ACTIONS.has(f.action) ? CONTROL_NO_ANSWER_MS : QUICK_NO_ANSWER_MS,
    )
    this.pending.set(f.control_id, { timer, finish, action: f.action, thread: f.thread_id, elsewhere })
  }

  /**
   * A built-in typed into the session's pane. The dispatch mark is set before anything is typed, so a restart in between reads
   * as "unknown outcome" and never types it a second time; the result is recorded before the frame is consumed.
   */
  private typed(f: Of<'session.control'>, finish: () => void): void {
    const { ctx } = this
    ctx.store.kvSet(`ctd:${f.control_id}`, '1')
    // no backstop timer: typing answers by itself (tmux calls have their own time limits)
    this.pending.set(f.control_id, { timer: null, finish, action: f.action, thread: f.thread_id })
    const done = (r: { ok: boolean; code?: ErrorCodeT; text: string }, after?: () => Promise<void>) => {
      this.pending.delete(f.control_id)
      this.record(f.control_id, r)
      finish()
      if (after) void after()
    }
    typeCommand(ctx, {
      thread_id: f.thread_id,
      command: f.command ?? '',
      ...(f.source !== undefined ? { source: f.source } : {}),
      ...(f.args !== undefined ? { args: f.args } : {}),
    })
      .then((o) => done(o.result, o.after))
      .catch((e) => {
        ctx.log.warn('typed command failed', { error: (e as Error).message })
        done({ ok: false, code: 'internal', text: "Couldn't type into the session." })
      })
  }

  /**
   * The owner's Stop: a job the session was at (null: Main's) is not carried on by itself, now or after a restart, and a wake it had set
   * itself goes too, with one line where Stop was pressed (`at`). Schedules stay. `pressed`: when, in ms.
   */
  private holdJob(thread: string | null, at: string, pressed = this.ctx.clock.now()): void {
    this.dropWakes(thread, at, pressed)
    try {
      stepJobsOf(this.ctx).hold(thread, pressed)
    } catch (e) {
      this.ctx.log.warn('job not held after a stop', { thread, error: (e as Error).message }) // the stop itself stands
    }
  }

  private dropWakes(thread: string | null, at: string, pressed: number): void {
    const { ctx } = this
    try {
      const lane = thread === null ? { kind: 'main' as const } : { kind: 'thread' as const, thread }
      // one set since a Stop that comes late (the Mac was asleep) stays; a minute is left for two clocks that differ
      if (!ctx.schedules?.wakeMe.dropOwn(lane, pressed + 60_000) || !ctx.config.thread(at)) return
      postSystemNotice(ctx, WAKE_STOPPED_LINE, {
        thread: threadRef(ctx, at),
        silent: true,
        agentText: WAKE_STOPPED_AGENT_TEXT,
      }).catch((e) => ctx.log.warn('stopped wake not told', { error: (e as Error).message }))
    } catch (e) {
      ctx.log.warn('wakes not dropped after a stop', { thread, error: (e as Error).message }) // the stop itself stands
    }
  }

  /**
   * The Stop of a thread's own session: its line is posted by the supervisor and is in no history here, so what the agent is to know of it
   * hangs on the thread's newest message and comes with the owner's next one (clock-meta.ts `system_notice`).
   */
  private noteStopLater(thread: string): void {
    try {
      noteForNextMessage(this.ctx, thread, OWNER_STOP_AGENT_TEXT)
    } catch (e) {
      this.ctx.log.warn('stop not noted for the agent', { thread, error: (e as Error).message }) // the stop itself stands
    }
  }

  /** Both stops end the target thread's turn. Main's mod also updates the missed-turn watch and needs a stop notice. */
  private stopped(thread: string, target: 'sdk' | 'main', elsewhere: Debt[] = []): void {
    const { ctx } = this
    const at = ctx.clock.now()
    noteTurnEnded(ctx, thread) // per thread: the update's offer is not made for a turn the owner ended
    ctx.seen.debt?.abandon(thread) // what the thread read and had not answered is the owner's to ask again: no wake, no row (#2058)
    this.holdJob(target === 'main' ? null : thread, thread)
    ctx.log.info('session control: stopped by owner', { thread_id: thread, at: new Date(at).toISOString() })
    if (target === 'main') {
      ctx.seen.noteStop(at)
      if (!ctx.env?.mainSdk) ctx.seen.turnStopped(ctx.mod.turnStartedAt) // SDK Main's host did it at the Stop itself
      ctx.store.kvSet('last_stop_at', String(at))
      postSystemNotice(ctx, OWNER_STOP_LINE, {
        thread: threadRef(ctx, thread),
        silent: true,
        agentText: OWNER_STOP_AGENT_TEXT,
      }).catch((e) => ctx.log.warn('stop notice not posted', { error: (e as Error).message }))
    }
    this.tellElsewhere(elsewhere)
  }

  /**
   * What the session of a Stop had read in other threads and not answered. Taken as Stop is pressed: the supervisor gives it up as it ends
   * the turn. A message that waits for a background job is not the turn's.
   */
  private owedElsewhere(f: Of<'session.control'>): Debt[] {
    const session = leadThreadFor(this.ctx.config.config, f.thread_id) ?? 'main'
    return (this.ctx.seen.debt?.live(session) ?? []).filter((d) => d.thread_id !== f.thread_id && !d.held_at)
  }

  /** One turn can have read messages of several threads, and Stop ends it for all: each other thread whose message gets no answer says so. */
  private tellElsewhere(owed: Debt[]): void {
    const { ctx } = this
    const left = owed.filter(
      (d) => !['answered', 'no_answer', 'posted'].includes(ctx.seen.debt?.get(d.message_id)?.state ?? ''),
    )
    for (const thread of new Set(left.map((d) => d.thread_id)))
      postSystemNotice(ctx, STOPPED_ELSEWHERE_LINE, {
        thread: threadRef(ctx, thread),
        silent: true,
        agentText: OWNER_STOP_AGENT_TEXT,
      }).catch((e) => ctx.log.warn('stop not told in another thread', { thread, error: (e as Error).message }))
  }

  private endedAs: string | undefined
  /** Runs `end`, which closes the cards of one prompt that is over; they say `why`. */
  closingAs(why: string, end: () => void): void {
    this.endedAs = why
    try {
      end()
    } finally {
      this.endedAs = undefined
    }
  }

  /**
   * Why a permission card whose prompt went away is closed, for the owner: their own Stop since it was made (in the chat, or of the whole
   * agent) is said as that. Any other reason stays as it is.
   */
  closedWhy(thread: string, madeAt: string, reason: string): string {
    const why = reason === 'prompt_over' ? (this.endedAs ?? reason) : reason
    if (why !== 'hook_gone' && why !== this.endedAs) return why
    const lead = leadThreadFor(this.ctx.config.config, thread)
    const stopped = (this.stops.get(lead ?? '') ?? 0) >= Date.parse(madeAt)
    return stopped || (!lead && stopMarkerKind(this.ctx.paths.home) === 'owner') ? 'owner_stopped' : why
  }

  pollMain() {
    if (this.ctx.env?.mainSdk) this.mainAgents.poll() // SDK Main's tasks go to the Your agent sheet on the same poll
    this.mainInventory.tick() // SDK Main's `/` list goes to the app on the same poll
    this.threadInventory.tick() // and so do the SDK threads' own
    this.liveReply.tick() // a look at the reply being written, in case the file watcher missed it
    this.pollStop()
  }

  /** Did Main's host answer the control that waits? The one part of the poll a computer without a relay needs. */
  pollStop() {
    if (!this.mainPending) return
    const r = mainControlResult(this.ctx.store.kvGet(`ctd:${this.mainPending}`))
    if (r && r.control_id === this.mainPending) this.finishMain(r)
  }
  private finishMain(r: ModControlResultT) {
    this.mainPending = undefined
    this.complete(r)
  }
  /** A result the mod reported on a sync. Unknown or already-answered ids are dropped. */
  onModResult(r: ModControlResultT): void {
    if (r.control_id !== this.mainPending) this.complete(r)
  }
  private complete(r: ModControlResultT) {
    const p = this.pending.get(r.control_id)
    if (!p) return
    this.pending.delete(r.control_id)
    this.ctx.clock.clearTimeout(p.timer)
    this.record(r.control_id, { ok: r.ok, ...(r.code ? { code: r.code } : {}), text: r.text })
    if (p.action === 'stop' && r.ok && !isTaskStopAnswer(r.text)) this.stopped(p.thread, 'main', p.elsewhere)
    p.finish()
  }

  /** Records (and sends) a result decided elsewhere: Option C's thread.session.control (router/controls.ts). */
  recordResult(controlId: string, r: { ok: boolean; code?: ErrorCodeT; text: string }): void {
    if (this.stored(controlId)) this.resend(controlId)
    else this.record(controlId, r)
  }

  /** A result was already recorded for this control id. */
  hasResult(controlId: string): boolean {
    return this.stored(controlId) !== undefined
  }

  /** A replayed control whose first run already finished: its stored result goes out again. */
  resend(controlId: string): void {
    const stored = this.stored(controlId)
    if (stored) this.send(this.fresh(stored))
  }

  // ---- results -----------------------------------------------------------------------------------------------------

  /** Drops the wake a session waits on after a usage limit (wake-me/limit-reset.ts). True: one was waiting. */
  private dropLimitWake(f: Of<'session.control'>, sdkLead: string | false | undefined): boolean {
    const { ctx } = this
    const main = ctx.env?.mainSdk && !leadThreadFor(ctx.config.config, f.thread_id)
    if (!ctx.schedules || (!sdkLead && !main) || !checkControlFresh(f.ts, ctx.clock.now()).ok) return false
    return stopLimitWake(ctx.schedules, sdkLead ? { kind: 'thread', thread: sdkLead } : { kind: 'main' })
  }

  private stored(controlId: string): Of<'session.control.result'> | undefined {
    const raw = this.ctx.store.kvGet(`ctl:${controlId}`)
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as Of<'session.control.result'>
    } catch {
      return undefined
    }
  }

  private record(controlId: string, r: { ok: boolean; code?: ErrorCodeT | string; text: string }): void {
    const { ctx } = this
    const text = Array.from(r.text, (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c))
      .join('')
      .slice(0, 4000)
    const code = ErrorCode.safeParse(r.code)
    const frame = sessionControlResultFrame(ctx.clock.now(), {
      control_id: controlId,
      ok: r.ok,
      ...(code.success ? { code: code.data } : {}),
      text,
    })
    ctx.store.kvSet(`ctl:${controlId}`, JSON.stringify(frame))
    ctx.store.kvDelete(`ctd:${controlId}`)
    this.remember(controlId)
    this.send(frame)
  }

  /** The stored result in a new envelope (its first id was acked): same control id and outcome. */
  private fresh(s: Of<'session.control.result'>): Of<'session.control.result'> {
    return { ...s, id: newUlid(), ts: new Date(this.ctx.clock.now()).toISOString() }
  }

  private send(frame: Of<'session.control.result'>): void {
    this.ctx.transport
      .sendDurable(frame)
      .catch((e) => this.ctx.log.warn('session control result not sent', { error: (e as Error).message }))
  }

  /** Keeps the newest KEEP_RESULTS results so the kv table cannot grow without bound. */
  private remember(controlId: string): void {
    const { store } = this.ctx
    let ids: string[] = []
    try {
      ids = JSON.parse(store.kvGet(INDEX_KEY) ?? '[]') as string[]
    } catch {
      ids = []
    }
    ids.push(controlId)
    while (ids.length > KEEP_RESULTS) {
      const old = ids.shift()
      if (old) store.kvDelete(`ctl:${old}`)
    }
    store.kvSet(INDEX_KEY, JSON.stringify(ids))
  }
}

/** A list reduced to its built-in rows: what a stale mod list may still say on SDK Main. Undefined stays undefined (the fixed built-ins stand in). */
function builtinRowsOnly(inv: SessionInventoryT | undefined): SessionInventoryT | undefined {
  return inv ? { ...inv, commands: inv.commands.filter((c) => c.source === 'builtin') } : undefined
}

/** `agent_stop` for SDK Main: the id must be a live, stoppable row of the snapshot held from its host (a miss: agent_not_found). Other actions pass. */
function mainAgentStopRefusal(ctx: BridgeContext, f: Of<'session.control'>) {
  if (f.action !== 'agent_stop') return undefined
  const now = ctx.clock.now()
  const verdict = checkSdkMainAgentStop(
    f,
    now,
    sdkMainState(ctx.paths.home, now)?.state.session_id,
    ctx.mod.liveMainAgents(),
  )
  if (verdict.ok) return undefined
  ctx.log.info('session control refused', { action: f.action, code: verdict.code })
  return { ok: false, code: verdict.code, text: verdict.message }
}
