// Schedule cards (S3.4, S6.1): preparing, publishing and applying them, and settling the ones a crash left open.
// Moved out of service.ts unchanged; each function runs with `this` set to the ScheduleService.
import {
  type ApplyResult,
  bindingFrom,
  type CardBinding,
  type CardKind,
  type CardT,
  type ChronosChangeT,
  clipUnits,
  composeScheduleCard,
  type ErrorCodeT,
  fromChronosChange,
  isWakeJobId,
  newUlid,
  otherAgent,
  payloadHash,
  runsInSession,
  type ScheduleApproved,
  type ScheduleCardBase,
  ScheduleCardBindingError,
  ScheduleCardPayload,
  type ScheduleChangeT,
  safeLine,
  shortWhenText,
  toChronosChange,
  trustOn,
  type ValidateResult,
  WAKE_ID_PREFIX,
} from '@talos-app/protocol'
import { ASK_AWAKE, claimAwakeQuestion } from '../awake-question.ts'
import { cardProblemForAgent, cardProblemLine } from '../card-problem-text.ts'
import { closeReplaced as closeReplacedCard, refuseCardLater, sendCard } from '../card-replace.ts'
import type { LedgerRow } from '../cards-ledger.ts'
import { localClock } from '../clock-meta.ts'
import { type BridgeContext, defaultThreadRef, postSystemNotice, threadRef } from '../context.ts'
import { noteDoneCard } from '../done-note.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { TEST_REQUIRED_FIELD, testRequiredProblem, untestedWarning } from '../heartbeat/tested.ts'
import { cardActionNotification, systemNotification } from '../notify.ts'
import { say } from '../owner-words.ts'
import { assertFrameFits, RelayRejectedError } from '../transport.ts'
import { localZone } from './discovery.ts'
import { shortWhen } from './format.ts'
import { heartbeatProblemOf } from './heartbeat-problem.ts'
import { applyTalosFields, memoryProblem } from './job-memory-run.ts'
import { cardZoneKey, proposerKey } from './kv-prune.ts'
import { lateStart, neverRuns, onceMoved, onceRunOf, onceTooLate } from './once-when.ts'
import type { ScheduleService } from './service.ts'
import { isTalosOnly } from './service-shared.ts'
import { hasHeartbeatMeta } from './worker-scope.ts'

const invalid = (error: string, path: string, message = error) => ({
  ok: false as const,
  error,
  code: 'schedule_invalid' as const,
  fields: [{ path, message }],
})

/**
 * validate -> compose -> ledger. Returns the card (not yet sent) or why not. The ledger row is `actor='bridge'`: only
 * those rows are ever applied by the bridge (S3.4).
 */
export async function prepareCard(
  this: ScheduleService,
  change: ScheduleChangeT,
  o: {
    proposedBy: 'agent' | 'owner_form'
    threadId: string
    origin: 'chat' | 'background'
    clientRef: string | null
    reason?: string
    supersedes?: string
    /** A thread's own session proposed it: the thread's name (the card names that session). */
    sessionName?: string
    /** The zone a new time was worked out in: the card is refused when the scheduler answers in another one. */
    zone?: string
    /** The agent gave a one-time `at` with an offset: the job stays at that moment, whatever zone the Mac is in then. */
    keepsMoment?: boolean
  },
): Promise<
  | { ok: true; card: CardT }
  | { ok: false; error: string; code?: ErrorCodeT; fields?: Array<{ path: string; message: string }> }
> {
  // The wake range belongs to wake_me (the bridge writes those jobs itself, with no card): no card makes or edits one there.
  const wakeId = change.op === 'create' ? change.draft.id : change.op === 'update' ? change.id : null
  if (wakeId !== null && isWakeJobId(wakeId))
    return invalid(
      `Job ids starting "${WAKE_ID_PREFIX}" are kept for wake_me timers. Pick another id; to change a wake, cancel it and set a new one.`,
      'id',
      'kept for wake_me timers',
    )
  const old = this.tooOldFor(change)
  if (old) return invalid(old, old.includes('meta') ? 'meta' : 'when')
  const split = toChronosChange(change)
  if (change.op === 'create' && change.draft.thread_id && !this.ctx.config.thread(change.draft.thread_id))
    return invalid('unknown thread', 'draft.thread_id', `unknown thread ${change.draft.thread_id}`)
  // a job's result is Claude's: it has no place in another agent's thread
  const into =
    change.op === 'create'
      ? (change.draft.thread_id ?? o.threadId)
      : change.op === 'update'
        ? change.set.thread_id
        : null
  if (into && otherAgent(this.ctx.config.thread(into)) !== undefined) {
    const error = 'Jobs can’t post in this thread yet. Choose another one.'
    return invalid(error, 'draft.thread_id')
  }
  let base: ScheduleCardBase | null = null
  let nextRuns: string[] = []
  let approved: ScheduleApproved | null = null
  if (change.op !== 'create') {
    const b = await this.baseOf(change.id)
    if (!b) return { ok: false, error: `no scheduled job "${change.id}"`, code: 'schedule_not_found' }
    base = b.base
    nextRuns = b.detail.next_runs
    if ((change.op === 'update' || change.op === 'delete') && base.schedule.etag !== change.base_etag)
      return {
        ok: false,
        error: say({
          mac: 'The job changed on your Mac. Reload it and try again.',
          linux: 'The job changed on your computer. Reload it and try again.',
        }),
        code: 'schedule_conflict',
      }
    if (change.op === 'adopt') {
      if (base.schedule.content_hash !== change.content_hash)
        return {
          ok: false,
          error: say({
            mac: 'The job changed on your Mac again. Reload it and try again.',
            linux: 'The job changed on your computer again. Reload it and try again.',
          }),
          code: 'schedule_conflict',
        }
      const ap = await this.adapter.approved(change.id)
      approved = ap
        ? {
            prompt: ap.prompt,
            guard: ap.guard,
            ...(ap.tools ? { tools: ap.tools } : {}),
            ...(ap.triggers_count ? { triggers_count: ap.triggers_count } : {}),
          }
        : null
    }
  }
  // A heartbeat in the meta has to be one this Talos reads in full, on a job that fires at several times a day. This is the
  // one place the agent's propose tool, the owner's schedule.patch frame and an adopt all pass through, so no card ever
  // offers an unreadable or unknown-kind heartbeat for approval (HB1b).
  const hbProblem = heartbeatProblemOf(change, base, defaultThreadRef(this.ctx).id)
  if (hbProblem) return invalid(hbProblem, 'meta')
  const memProblem = memoryProblem(change, base)
  if (memProblem) return invalid(memProblem, 'memory')
  // test_required (docs/HEARTBEAT.md): a heartbeat that ends up ON with no passing test of these exact settings goes ahead with a
  // warning on its card, whichever door it came by. Only settings that cannot be judged at all are refused.
  const needTest = testRequiredProblem(this.ctx.paths.home, this.now(), change, base)
  const untested = untestedWarning(this.ctx.paths.home, this.now(), change, base)
  if (needTest) return invalid(needTest, TEST_REQUIRED_FIELD)
  // Only the result thread changes (a Talos-only field): Chronos has nothing to validate or write, and refuses an empty change.
  const threadOnly = isTalosOnly(split)
  if (change.op === 'update' && change.set.thread_id && !this.ctx.config.thread(change.set.thread_id))
    return invalid('unknown thread', 'set.thread_id', `unknown thread ${change.set.thread_id}`)
  const v: ValidateResult =
    threadOnly && base
      ? {
          ok: true,
          normalized: split.chronos,
          preview: {
            when_text: shortWhenText(base.schedule.when_text),
            next_runs: nextRuns,
            tz: this.lastGood?.health.tz ?? localZone(),
          },
          expectedEtag: base.schedule.etag,
        }
      : await this.adapter.validate(split.chronos, ...(o.keepsMoment && o.zone ? [o.zone] : []))
  if (!v.ok) {
    const text = v.errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)).join('; ')
    return { ok: false, error: `${v.code}: ${text}`, code: v.code, fields: v.errors }
  }
  if (o.zone !== undefined && v.preview.tz !== o.zone)
    return {
      ok: false,
      error: `The scheduler's time zone just changed from ${o.zone} to ${v.preview.tz}. Nothing was proposed. Propose it again.`,
      code: 'schedule_conflict',
    }
  const never =
    o.proposedBy === 'agent'
      ? neverRuns(onceRunOf(change, base?.schedule), v.preview.next_runs, this.now(), v.preview.tz)
      : undefined
  if (never) return invalid(never, 'when')
  // deleting a wake_me timer: the card names the time the wake fires, as Schedules does (wake-me/shown.ts)
  const wake = change.op === 'delete' && base ? this.wakeMe.shown(base.schedule) : null
  const preview =
    wake && wake !== base?.schedule
      ? { ...v.preview, when_text: shortWhenText(wake.when_text), next_runs: wake.next_run ? [wake.next_run] : [] }
      : v.preview
  const final = fromChronosChange(v.normalized, split.threadId, split.memory)
  const now = this.iso()
  const reminder =
    final.op === 'create' &&
    o.proposedBy === 'agent' &&
    !o.sessionName &&
    runsInSession(final.draft) &&
    this.lastGood?.schedules.some((j) => j.runner === 'session') === false
  let card: CardT
  try {
    card = composeScheduleCard(final, preview, approved, {
      cardId: `c_${newUlid()}`,
      threadId: o.threadId,
      now,
      origin: o.origin,
      proposedBy: o.proposedBy,
      agentName: this.ctx.config.config.agent.name,
      expectedEtag: v.expectedEtag,
      clientRef: o.clientRef,
      threadName: (t) =>
        t
          ? (this.ctx.config.thread(t)?.name ?? t)
          : (this.ctx.config.thread(this.ctx.config.config.default_thread)?.name ?? 'Default'),
      base,
      ...(trustOn(this.ctx.config.config) ? { trust: true } : {}),
      ...(o.reason ? { reason: o.reason } : {}),
      ...(o.supersedes ? { supersedes: o.supersedes } : {}),
      ...(o.sessionName ? { sessionName: o.sessionName } : {}),
      ...(reminder ? { reminder } : {}),
      chronosMemory: this.chronosMemoryState(),
    })
  } catch (e) {
    if (e instanceof ScheduleCardBindingError) return { ok: false, error: e.message, code: 'schedule_conflict' }
    throw e
  }
  if (untested) {
    // the warning is part of what the owner approves: bound into the hash like the rest of the card
    card = { ...card, warning: withWarning(card.warning, untested) }
    card.payload_hash = payloadHash(bindingFrom(card))
  }
  try {
    assertFrameFits(cardCreateFrame(this.now(), card))
  } catch (e) {
    return { ok: false, error: (e as Error).message, code: 'too_large' }
  }
  this.ctx.ledger.create(card, 'bridge')
  if (o.keepsMoment && o.zone) this.ctx.store.kvSet(cardZoneKey(card.id), o.zone)
  return { ok: true, card }
}

/** Sends card.create (the ledger row exists first, so a resolve can never beat it). */
export async function publishCard(this: ScheduleService, card: CardT) {
  const { ctx } = this
  try {
    await sendCard(ctx, cardCreateFrame(this.now(), card), card.supersedes)
  } catch (e) {
    if (e instanceof RelayRejectedError) {
      refuseCardLater(ctx, card.id)
      this.forgetCard(card.id)
    }
    throw e
  }
  this.closeReplaced(card)
  ctx.expiry?.sync()
}

/**
 * The card this one supersedes can no longer be approved. Called once the replacement is sent, or approved without a card. Never
 * throws: the replacement stands by then, so a store that cannot be written is logged and tried again.
 */
export function closeReplaced(this: ScheduleService, card: CardT) {
  if (card.supersedes) closeReplacedCard(this.ctx, card.id, card.supersedes)
}

/**
 * Cards this process has queued an apply for. The start-up sweep must not take them for ones a crash left behind (an approval the
 * relay held while the bridge was off arrives just before the sweep). Process-wide on purpose: card ids are unique, and the sweep
 * can be run on a stand-in `this`, so nothing here hangs off the service.
 */
const applying = new Set<string>()

/** The owner pressed a button on a bridge-owned card (inbound has run the SPEC 4.5 checks). */
export function onCardResolved(
  this: ScheduleService,
  row: LedgerRow,
  action: 'primary' | 'kill' | 'revise',
  approved: CardBinding,
  cardId: string,
  note?: string,
) {
  const payload = ScheduleCardPayload.safeParse(approved.payload)
  const byAgent = payload.success && payload.data.proposed_by === 'agent'
  if (action !== 'primary') {
    // declined or sent back: once the agent's note is on its way (the router reads who proposed the card), nothing reads it
    const forget = () => this.forgetCard(cardId)
    if (!byAgent) forget()
    else {
      // KILL and REVISE reach the agent like any card, with the owner's note: REVISE is how they steer a proposal (S8.2)
      const sent = this.ctx.emit(
        cardActionNotification({
          thread: threadRef(this.ctx, row.thread_id),
          card: {
            id: cardId,
            title: row.binding.title,
            primary_label: row.binding.primary_label,
            kill_label: row.binding.kill_label,
          },
          action,
          ts: this.iso(),
          note,
          clock: localClock(this.ctx, this.iso()),
        }),
      )
      void sent.finally(forget)
    }
    return
  }
  applying.add(cardId)
  void this.enqueue(() => this.applyCard(row, approved, cardId))
    .catch((e) => this.log('schedule apply failed', { card: cardId, error: (e as Error).message }))
    .finally(() => applying.delete(cardId))
}

/** S3.4: split, write under Chronos's lock, check the etag, write the sidecar, report. */
export async function applyCard(this: ScheduleService, row: LedgerRow, approved: CardBinding, cardId: string) {
  let ended = false
  const finish = async (ok: boolean, text: string) => {
    ended = true
    await this.endCard(row, cardId, ok, text, true)
  }
  try {
    await this.applyCardInner(approved, finish)
  } catch (e) {
    this.log('schedule apply failed', { card: cardId, error: (e as Error).message })
    // A slow, killed or unreadable Chronos write must still END the card. Chronos may have written before it was cut off,
    // so the text says "check it", not "nothing saved" (review R1).
    if (!ended)
      await finish(
        false,
        "The scheduler didn't answer in time, so this may or may not have been saved. Check it in Schedules, then ask again.",
      )
  }
}

/** The card's last word: ledger, card.update, a refresh, and the agent told (done-note.ts: now or with the owner's next message). Only the bridge's own write path calls it. */
export async function endCard(
  this: ScheduleService,
  row: LedgerRow,
  cardId: string,
  ok: boolean,
  text: string,
  /** The owner tapped on a card, maybe from the lock screen where a failed card makes no sound: a failure also leaves a line in the thread. */
  tellOwnerOnFailure = false,
) {
  const { ctx } = this
  const closed = ctx.ledger.finish(cardId, ok)
  this.forgetCard(cardId)
  if (!closed) {
    // already closed by someone else: no second word to the phone, but the write may have happened, so the lists stay fresh
    this.chronos()?.invalidate()
    await this.refresh().catch(() => {})
    return
  }
  const thread = cardThread(ctx, row)
  const made = ScheduleCardPayload.safeParse(row.binding.payload)
  const asks = ok && made.success && made.data.change.op === 'create' && claimAwakeQuestion(ctx)
  const applied = `Card ${cardId} → PRIMARY. The bridge applied it: ${text}`
  // before anything is awaited: a stop in the waits below cannot lose it
  const waits = ok && !asks && noteDoneCard(ctx, row, thread.id, `${applied} Nothing for you to do.`)
  // Only the first close gets here, so one line per card, also after a restart. Posted before the relay's answer to card.update is
  // awaited (up to 8 s), so a stop in that wait cannot lose it; its rows are written before its first await. It pushes (not silent).
  if (!ok && tellOwnerOnFailure)
    void postSystemNotice(ctx, cardProblemLine(row.binding.title, text, row.resolution), {
      thread,
    }).catch(() => {})
  // Without a relay no card shows how it ended: the chat on this Mac says it, and a yes nobody gave is seen there too
  if (ok && !ctx.env.relayUrl) void postSystemNotice(ctx, `${row.binding.title}. ${text}`, { thread }).catch(() => {})
  await ctx.transport
    .sendDurable(
      cardUpdateFrame(this.now(), {
        card_id: cardId,
        state: ok ? 'done' : 'failed',
        result: { ok, text, at: this.iso() },
      }),
    )
    .catch((e) => this.log('card.update not sent', { error: (e as Error).message }))
  this.chronos()?.invalidate()
  await this.refresh().catch(() => {})
  if (waits) return
  await ctx
    .emit(
      systemNotification({
        thread,
        text: ok
          ? `${applied} ${asks ? `It runs only while this Mac is awake, so now ${ASK_AWAKE}` : 'Nothing for you to do.'}`
          : cardProblemForAgent(cardId, text),
        ts: this.iso(),
        id: `${cardId}-applied`,
      }),
    )
    .catch(() => {})
}

export async function applyCardInner(
  this: ScheduleService,
  approved: CardBinding,
  finish: (ok: boolean, text: string) => Promise<void>,
) {
  const { ctx } = this
  const cardId = approved.id
  const p = ScheduleCardPayload.safeParse(approved.payload)
  if (!p.success) return finish(false, 'The card could not be read. Nothing was saved. Ask again.')
  // Fail closed (S3.7): a card drawn while Talos managed the registry must not write once Chronos stopped enforcing approval
  this.chronos()?.invalidate()
  const snap = await this.safeSnapshot()
  if (!this.managed(snap))
    return finish(
      false,
      say({
        mac: 'Talos no longer manages this scheduler (approval is off at the Mac). Nothing was saved. In Schedules, tap How to fix, then Let Talos run my jobs, then ask again.',
        linux:
          'Talos no longer manages this scheduler (approval is off on this computer). Nothing was saved. Run `talos-app schedules adopt` on this computer, then ask again.',
        windows:
          "Talos no longer manages this scheduler, and it can't take it over on a Windows PC yet. Nothing was saved.",
      }),
    )
  const { change, expected_etag: expected, preview } = p.data
  const split = toChronosChange(change)
  const d = await this.ensure()
  if (d.state !== 'ready') return finish(false, 'The scheduler is not available. Nothing was saved. Ask again.')
  // A thread session's change or delete is the owner's approval of THAT thread's job: if the job moved, was switched to a
  // background runner or became a heartbeat since the card was drawn, it is no longer what was shown.
  const recorded = ctx.store.kvGet(proposerKey(cardId))
  const proposer = this.cardProposer(cardId)
  if (change.op === 'update' || change.op === 'delete') {
    const cur = await d.adapter.detail(change.id, null).catch(() => null)
    const j = cur?.detail.schedule
    // No row at all (lost, or a card from before the rows were kept for main) cannot be told from a thread session's card
    // whose scope check was skipped: for a job that runs in a session, fail closed.
    if (recorded === undefined && j && runsInSession(j) && j.kind !== 'command' && !hasHeartbeatMeta(j.meta))
      return finish(false, "Nothing was changed: this card's origin can't be checked. Ask again.")
    if (proposer && j && !this.inScope({ thread: proposer }, j))
      return finish(false, 'This job moved to another thread; nothing changed.')
  }
  // the job as it is now, not as it was when the card was drawn
  const baseNow = change.op === 'create' ? null : ((await this.baseOf(change.id).catch(() => null))?.base ?? null)
  // The card promised a moment; the scheduler would read the same digits in the zone the Mac is in now.
  const once = onceRunOf(change, baseNow?.schedule)
  // One given as a moment stays at it, unless the scheduler can't keep a zone.
  const zone = ctx.store.kvGet(cardZoneKey(cardId))
  const pinned = zone && this.chronos()?.hasFeature('once_zone') ? zone : undefined
  if (!pinned && onceMoved(once, preview.tz, snap.health.tz))
    return finish(
      false,
      `The scheduler's time zone changed from ${preview.tz} to ${snap.health.tz} after this card was drawn, so the job would run at another time. Nothing was saved. Ask again.`,
    )
  // A card can wait a day. Past the job's catch-up window the scheduler takes the job and never starts it.
  if (onceTooLate(once, this.now(), pinned ?? snap.health.tz))
    return finish(
      false,
      'The time for this job has passed, so it would never run. Nothing was saved. Pick a later time.',
    )
  // The test that let this card be drawn may be a day old by the time it is approved: ask again, against the job as it is now.
  const needTest = testRequiredProblem(ctx.paths.home, this.now(), change, baseNow)
  if (needTest)
    return finish(false, needTest.replace('Nothing was saved.', 'Nothing was saved. Test again, then ask again.'))
  // untested (or a pass that aged out since the card was drawn): saved all the same, and the result says so
  const untested = untestedWarning(ctx.paths.home, this.now(), change, baseNow)
  let r: ApplyResult
  if (isTalosOnly(split) && change.op === 'update') {
    // nothing for Chronos to write: confirm the job is still the revision the card showed, then only the sidecar changes
    const x = await d.adapter.detail(change.id, null)
    r = !x
      ? { ok: false, code: 'schedule_not_found', message: 'gone' }
      : x.detail.schedule.etag !== change.base_etag
        ? { ok: false, code: 'schedule_conflict', message: 'moved' }
        : { ok: true, etag: x.detail.schedule.etag }
  } else r = await d.adapter.apply(split.chronos as ChronosChangeT, expected, ...(zone ? [zone] : []))
  if (!r.ok) {
    // Asking again fails the same way until the owner fixes what Chronos names, so the card carries Chronos's own reason (#2220)
    if (r.code === 'delete_failed') return finish(false, deleteFailedText(r.message))
    // a delete has no draft to be wrong: this is another job's broken record, or an error Chronos has no code for
    if (change.op === 'delete' && r.code === 'schedule_invalid') return finish(false, deleteFailedText(r.message))
    const text: Record<string, string> = {
      schedule_conflict: say({
        mac: 'The job changed on your Mac after this card was drawn. Nothing was saved. Ask again.',
        linux: 'The job changed on your computer after this card was drawn. Nothing was saved. Ask again.',
      }),
      schedule_invalid: 'The scheduler no longer accepts this change as drawn. Nothing was saved. Ask again.',
      held: 'The job is on hold because its files changed outside the app. Nothing was saved. Review it in Schedules.',
      schedule_not_found: 'The job no longer exists. Nothing was saved.',
    }
    return finish(false, text[r.code] ?? 'Nothing was saved. Ask again.')
  }
  if (r.etag !== expected) {
    // Chronos wrote under its own lock, so the record is whatever it wrote: report it, never trust it.
    ctx.log.security('schedule apply produced an unexpected etag', {
      card_id: cardId,
      job: 'id' in change ? change.id : change.draft.id,
    })
    return finish(false, 'The job was written, but not as the card showed. Check it in Schedules.')
  }
  const id = change.op === 'create' ? change.draft.id : change.id
  let sideErr = ''
  let memErr = ''
  try {
    const side = applyTalosFields(this.jobMemory, this.sidecar, id, change, split)
    sideErr = side.thread
    memErr = side.memory
  } catch (e) {
    sideErr = (e as Error).message
  }
  // Nothing but the sidecar was to change and it was not written: the owner's change did not happen, so say so.
  if (change.op === 'update' && isTalosOnly(split) && (sideErr || memErr))
    return finish(false, `Nothing was saved (${sideErr || memErr}). Try again.`)
  let text: string
  if (change.op === 'delete') text = 'Deleted.'
  else {
    const x = await d.adapter.detail(id, null).catch(() => null)
    // The scheduler's own answer wins, also when it has no next run (the job is off, or its one time has passed).
    const next = x ? x.detail.next_runs[0] : preview.next_runs.find((r) => Date.parse(r) > this.now())
    const tz = x ? (this.lastGood?.health.tz ?? preview.tz) : preview.tz
    text = change.op === 'adopt' ? 'Approved as it is on disk.' : 'Saved.'
    if (next) text += ` Next run ${shortWhen(next, tz)}.`
    else if (x) text += lateStart(once, x.detail.schedule, snap.health.paused_all, tz, pinned)
  }
  if (sideErr) text = `${text.replace(/\.$/, '')}. Result thread not set (${sideErr}).`
  if (memErr) text = `${text.replace(/\.$/, '')}. Memory setting not saved (${memErr}).`
  if (untested) text = `${text} ${untested}`
  return finish(true, text)
}

/** The card's thread, or the default thread when it was deleted meanwhile (as settings cards do). */
const cardThread = (ctx: BridgeContext, row: LedgerRow) =>
  ctx.config.thread(row.thread_id) ? threadRef(ctx, row.thread_id) : defaultThreadRef(ctx)

/** The scheduler may have written the job before the bridge stopped: it is not said to be unsaved. */
const RESTARTED_SAVING = 'The bridge restarted while saving this. Check it in Schedules, then ask again.'

/**
 * The card kinds this sweep ends: the ones no other service ends after a restart. A list of what to end, never of what to skip: every other card
 * the bridge makes belongs to the service that made it, which knows if its work is under way and what may be true (SlackReply,
 * ActionRuleAsks and ConfigProposals recover(), the dialog services). This sweep runs late, once the scheduler has answered,
 * so failing one of those here could say "failed" over work that is being done right now (#2150).
 */
const SWEPT_KINDS: ReadonlySet<CardKind> = new Set<CardKind>(['schedule', 'app_action', 'undo'])

/** `result.text` of a card (CardT) holds this many characters. */
const CARD_RESULT_MAX = 500

/** Chronos's sentence as card text: it can name a file, so controls go, and a longer text than a card holds would lose the frame. */
export function deleteFailedText(message: string): string {
  const line = safeLine(message).trim()
  if (!line) return 'The job was not deleted. Check it in Schedules.'
  // Chronos's own refusals say what became of the job; anything else (an error it did not expect) is only a reason
  const said = line.startsWith('the job ') ? line : `the scheduler could not delete this job: ${line}`
  const text = `${said.charAt(0).toUpperCase()}${said.slice(1)}`
  return text.length < CARD_RESULT_MAX
    ? `${text.replace(/\.$/, '')}.`
    : `${clipUnits(text, CARD_RESULT_MAX - 1).trimEnd()}\u2026`
}

/** A restart can leave an approved card between "resolved" and "done"; it must not hang there. */
export async function failStuckCards(this: ScheduleService) {
  if (this.stopped) return
  for (const row of this.ctx.ledger.list('resolved')) {
    if (row.actor !== 'bridge' || row.resolution?.action !== 'primary') continue
    if (!SWEPT_KINDS.has(row.binding.kind)) continue
    if (applying.has(row.id)) continue // approved in this process and queued to apply: not a crash's leftover
    if (this.ctx.apps?.isRunning(row.id)) continue // an app card whose tool this process is running right now
    if (!this.ctx.ledger.finish(row.id, false)) continue // closed by someone else meanwhile: say nothing more
    // The owner approved it and may have left; the restart is the only word they get. Now, before the relay's answer is awaited.
    if (row.binding.kind === 'schedule')
      void postSystemNotice(this.ctx, cardProblemLine(row.binding.title, RESTARTED_SAVING, row.resolution), {
        thread: cardThread(this.ctx, row),
      }).catch(() => {})
    await this.ctx.transport
      .sendDurable(
        cardUpdateFrame(this.now(), {
          card_id: row.id,
          state: 'failed',
          result: {
            ok: false,
            text:
              row.binding.kind === 'app_action'
                ? 'Talos restarted before this finished. It may not have run. Check before asking again.'
                : row.binding.kind === 'undo'
                  ? 'Undo was removed from Talos before this finished. Check the folder.'
                  : RESTARTED_SAVING,
            ...(row.binding.kind === 'schedule' ? {} : { ran: 'unknown' as const }),
            at: this.iso(),
          },
        }),
      )
      .catch(() => {})
    // The agent hears it as for any failed card.
    if (row.binding.kind === 'schedule') {
      const thread = cardThread(this.ctx, row)
      await this.ctx
        .emit(
          systemNotification({
            thread,
            text: cardProblemForAgent(row.id, RESTARTED_SAVING),
            ts: this.iso(),
            id: `${row.id}-applied`,
          }),
        )
        .catch(() => {})
    }
  }
}

/** A card's warning with the untested line added; a card holds 160 characters, and the one it had already (full permissions) wins. */
function withWarning(had: string | undefined, add: string): string {
  if (!had) return add
  const both = `${had} ${add}`
  return both.length <= 160 ? both : had
}
