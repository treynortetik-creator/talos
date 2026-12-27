// The router's side of the quiet-agent notice: builds the watch from the router's own pieces, and ticks it together with the session-error
// watch (session-error-wiring.ts), so router.ts holds one field and one tick for both.
import {
  type MessageT,
  newId,
  QUIET_LINES_FEATURE,
  sanitizePaneLines,
  threadSessionMode,
  type WorkersFileT,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { quietLinesFrame, replyFrame, turnPushFrame } from '../frames-out.ts'
import { assertFrameFits, LiveTransport } from '../transport.ts'
import type { WorkerStore } from '../worker/store.ts'
import { wireMainStop } from './main-stop-wiring.ts'
import { QuietWatch, quietKey } from './quiet-watch.ts'
import { QUIET } from './quiet-words.ts'
import { wireSessionErrors } from './session-error-wiring.ts'
import type { StopWatch } from './stop-watch.ts'
import { stopToldSince, wireStopWatch } from './stop-wiring.ts'
import { cardWaiting, OLD_WAY_TEXT, TurnPush } from './turn-push.ts'
import { WorkerEventsFeed } from './worker-events-feed.ts'

export function wireQuiet(
  ctx: BridgeContext,
  store: () => WorkerStore,
  errorDeps: Parameters<typeof wireSessionErrors>[1],
): {
  tick(file: WorkersFileT | null, dedicated: (thread: string) => boolean): void
  quiet: QuietWatch
  /** Says why a thread's agent stopped (stop-watch.ts); its onWorkerStopped is the worker engine's port. */
  stop: StopWatch
  /** From `ready.features`: the pane lines are sent only to a relay that lists them. */
  setRelayFeatures(features: readonly string[]): void
} {
  const errors = wireSessionErrors(ctx, errorDeps)
  // Each ended turn owns a separate frame, even when the next turn starts before the outbox recovers.
  const retryPrefix = 'turn_push_retry:'
  let checkRetries = true // the first poll also recovers frames left by a previous bridge
  type Push = ReturnType<typeof turnPushFrame>
  let relayFeaturesKnown = false
  function enqueue(frame: Push | ReturnType<typeof replyFrame>, settle: () => void) {
    assertFrameFits(frame)
    ctx.store.db.transaction(() => {
      ctx.store.outboxAdd(frame.id, frame.type, JSON.stringify(frame), ctx.clock.now())
      settle()
    })()
    // Once committed, the regular ack and outbox replay paths own delivery.
    try {
      ctx.transport.sendEphemeral(frame)
    } catch (err) {
      ctx.log.warn('turn push queued for replay', { error: (err as Error).message })
    }
  }
  function enqueueLegacyNotice(frame: Push, key: string) {
    const message: MessageT = {
      id: `m_${frame.id}`,
      thread_id: frame.thread_id,
      author: 'system',
      kind: 'text',
      text: OLD_WAY_TEXT,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: frame.ts,
    }
    enqueue({ ...replyFrame(ctx.clock.now(), message), id: frame.id }, () => {
      ctx.store.addMessage(message)
      ctx.store.kvDelete(key)
    })
  }
  function retryPushes() {
    // Wait for the connected relay's feature list before turning an unsent completion into an outbox row.
    if (!checkRetries || !relayFeaturesKnown || !(ctx.transport instanceof LiveTransport && ctx.transport.connected))
      return
    try {
      for (const key of ctx.store.kvKeys(retryPrefix)) {
        const raw = ctx.store.kvGet(key)
        if (!raw) continue
        const frame = JSON.parse(raw) as Push
        if (turn.enabled()) enqueue(frame, () => ctx.store.kvDelete(key))
        else enqueueLegacyNotice(frame, key)
      }
      checkRetries = false
    } catch (err) {
      ctx.log.warn('turn push still waiting for outbox', { error: (err as Error).message })
    }
  }
  const turn = new TurnPush({
    now: () => ctx.clock.now(),
    kvGet: (key) => ctx.store.kvGet(key),
    kvSet: (key, value) => ctx.store.kvSet(key, value),
    kvDelete: (key) => ctx.store.kvDelete(key),
    kvKeys: (prefix) => ctx.store.kvKeys(prefix),
    dedicated: (t) => threadSessionMode(ctx.config.config, t) === 'dedicated',
    everyReply: (t) => ctx.config.config.threads.find((x) => x.id === t)?.notify === 'all',
    file: () => errorDeps.workers().read(),
    reason: (thread, evt) => stop.reasonNow(thread, evt),
    cardPending: (thread, since) => cardWaiting(ctx, thread, since, ctx.clock.now()),
    send: (thread, text, outcome, settle) => {
      const frame = turnPushFrame(ctx.clock.now(), thread, text, outcome)
      try {
        enqueue(frame, settle)
        return true
      } catch (err) {
        ctx.log.warn('turn push waiting for outbox', { thread, error: (err as Error).message })
        try {
          checkRetries = true
          ctx.store.db.transaction(() => {
            ctx.store.kvSet(retryPrefix + frame.id, JSON.stringify(frame))
            settle()
          })()
          return true
        } catch (saveError) {
          // The original owed record survives both rolled-back transactions.
          ctx.log.warn('turn remains owed', { thread, error: (saveError as Error).message })
          return false
        }
      }
    },
    sendOldWay: async (thread, text) => {
      try {
        await postSystemNotice(ctx, text, { thread: threadRef(ctx, thread) })
      } catch (err) {
        ctx.log.warn('turn push not sent the old way', { thread, error: (err as Error).message })
      }
    },
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
  ctx.turnPush = turn
  // a stop line whose push is the turn push's (owed at its turn end, or about a stop the paid turn push already told) is posted silent
  const stop = wireStopWatch(ctx, errors, errorDeps.workers, (thread, at) => turn.quietsLine(thread, at))
  // the main session's own stop line (main-stop.ts), read on the same poll
  const mainStop = wireMainStop(ctx)
  // the supervisor's worker events (worker-events.jsonl), read at each tick: a turn that ended or a session that exited is looked at now
  const events = new WorkerEventsFeed({
    home: ctx.paths.home,
    kvGet: (key) => ctx.store.kvGet(key),
    kvSet: (key, value) => ctx.store.kvSet(key, value),
    onEvent: (evt) => {
      stop.onWorkerStopped(evt) // first: its line is decided while the turn still owes its push
      turn.onEvent(evt)
    },
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
  let linesOk = false
  const quiet = new QuietWatch({
    now: () => ctx.clock.now(),
    store,
    seen: (key) => ctx.store.kvGet(key) !== undefined,
    mark: (key) => ctx.store.kvSet(key, String(ctx.clock.now())),
    unmark: (keys) =>
      ctx.store.db.transaction(() => {
        for (const key of keys) ctx.store.kvDelete(key)
      })(),
    post: async (where, session, lines) => {
      const id = newId('m')
      await postSystemNotice(ctx, QUIET.text(threadRef(ctx, session).name), {
        id,
        thread: threadRef(ctx, where),
        actions: [{ kind: 'open_terminal', thread: session }],
        throwIfUnsent: true,
      })
      // the pane lines go in app only, in a frame of their own (never in the notice, which is stored and pushed), cleaned again here
      const shown = sanitizePaneLines(lines)
      if (linesOk && shown.length > 0) {
        try {
          ctx.transport.sendEphemeral(quietLinesFrame(ctx.clock.now(), id, where, shown))
        } catch (e) {
          ctx.log.warn('quiet lines not sent', { error: (e as Error).message })
        }
      }
    },
    stopToldSince: (thread, at) => stopToldSince(ctx, thread, at),
    jobRuns: (id) => {
      const d = ctx.seen.debt?.get(id)
      return !!d?.held_at && (d.state === 'open' || d.state === 'nudged')
    },
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
  return {
    quiet,
    stop,
    setRelayFeatures: (features) => {
      linesOk = features.includes(QUIET_LINES_FEATURE)
      relayFeaturesKnown = true
      turn.setRelayFeatures(features)
    },
    tick: (file, dedicated) => {
      ctx.sessionErrors?.offerGoOn(file, dedicated)
      errors.tick(file, dedicated)
      stop.tick(file, dedicated)
      mainStop.tick(stop.awakeFrom()) // after the stop watch: it keeps the awake clock
      quiet.tick(file, dedicated)
      retryPushes()
      events.tick() // last, and it never throws: a store or log it cannot read never keeps the watches above from their look
      turn.tick() // after the events: a turn_ended read this tick pays with its outcome before any fallback looks
    },
  }
}

/**
 * The "stopped before it answered" line for messages in `thread` (router.ts reportUnanswered). If the owner was already told one of them was quiet
 * (quiet-watch.ts) it says only what changed, naming the session's thread; otherwise it is the plain line it always was.
 */
export function unansweredLine(ctx: BridgeContext, store: WorkerStore, thread: string, ids: readonly string[]): string {
  if (!ids.some((id) => ctx.store.kvGet(quietKey(id)) !== undefined))
    return "This thread's session stopped before it answered. Send the message again to carry on."
  return QUIET.stoppedAfter(threadRef(ctx, store.route(ids[0] as string)?.thread_id ?? thread).name)
}
