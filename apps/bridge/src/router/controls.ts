// `thread.session.control` (docs/OPTION-C.md): park, resume, restart or start fresh one thread's own session. The hub
// only checks and passes it on as a wake file (session-control.ts, shared with the main session's `thread_session` tool);
// the desktop supervisor does the work. The result is recorded like a session.control result (same frame, same replay
// rule), so a relay replay never runs it twice.
import { setTimeout as wait } from 'node:timers/promises'
import {
  checkControlFresh,
  type Frame,
  REWIND_WAKE_MS,
  STEP_JOB_ID_PREFIX,
  sharedRewinds,
  supervisorFresh,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { RESET_REFUSAL, signedBeforeReset } from '../history-recover.ts'
import { readRewindResult } from '../sdk-thread/store.ts'
import { changed, dispatchMainRewind, mainRewindResult } from '../session/sdk-main-rewind.ts'
import { stepJobsOf } from '../step-jobs/service.ts'
import { WorkersReader, writeControl } from '../worker/files.ts'
import { controlThreadSession } from './session-control.ts'
import { stableMessageId } from './unanswered-report.ts'

type Of<T extends Frame['type']> = Extract<Frame, { type: T }>

/** Cancels of a pending wake still running, by control id: a replay while the first is at the scheduler joins it. */
const cancelling = new Set<string>()

export function onThreadSessionControl(
  ctx: BridgeContext,
  f: Of<'thread.session.control'>,
  finish: () => void,
  raw: Record<string, unknown>,
  workers: WorkersReader = new WorkersReader(ctx.paths.home),
): void | Promise<void> {
  if (ctx.session.hasResult(f.control_id)) ctx.session.resend(f.control_id)
  else if (f.action === 'permissions') {
    const fresh = checkControlFresh(f.ts, ctx.clock.now())
    if (signedBeforeReset(ctx.store, f.ts)) ctx.session.recordResult(f.control_id, RESET_REFUSAL)
    else if (!fresh.ok) ctx.session.recordResult(f.control_id, { ok: false, text: fresh.message })
    else if (f.permissions && ctx.permissionModeConsent)
      return ctx.permissionModeConsent
        .fromMenu(f.thread_id, f.permissions)
        .catch(() => ({ ok: false, text: 'This chat couldn’t change its permissions. Try again.' }))
        .then((result) => ctx.session.recordResult(f.control_id, result))
        .finally(finish)
    else ctx.session.recordResult(f.control_id, { ok: false, text: 'This chat can’t change its permissions.' })
  } else if (f.action === 'rewind') {
    return rewindChat(ctx, f, workers, raw).finally(finish)
  } else if (f.action === 'main_take') {
    // recorded at once (the take is accepted when it is stamped); Main's hand-overs go on in the background
    ctx.session.recordResult(f.control_id, signedBeforeReset(ctx.store, f.ts) ? RESET_REFUSAL : mainTake(ctx, f))
  } else if (f.action === 'cancel_wake') {
    if (signedBeforeReset(ctx.store, f.ts)) ctx.session.recordResult(f.control_id, RESET_REFUSAL)
    else {
      // a replay while the first is still at the scheduler: the first records the result
      if (cancelling.has(f.control_id)) {
        finish()
        return
      }
      // consumed only once the result is recorded, so a crash mid-cancel is replayed, not lost
      void cancelWake(ctx, f).finally(finish)
      return
    }
  } else
    ctx.session.recordResult(
      f.control_id,
      signedBeforeReset(ctx.store, f.ts)
        ? RESET_REFUSAL
        : controlThreadSession(ctx, { thread_id: f.thread_id, action: f.action, by: 'owner' }, workers),
    )
  finish()
}

/**
 * The owner's Cancel on a pending wake (docs/OPTION-C.md "Wake me"): the owner may cancel any wake. It deletes the scheduler's
 * job, so it waits on the schedule queue; the result is recorded (and sent) when that is done, success or not.
 */
async function cancelWake(ctx: BridgeContext, f: Of<'thread.session.control'>) {
  // Stop on a job with several steps comes as the same action, naming the job: no newer relay is needed for it
  if (f.wake_id?.startsWith(STEP_JOB_ID_PREFIX)) {
    let r: Parameters<typeof ctx.session.recordResult>[1]
    try {
      r = stepJobsOf(ctx).stop(f.wake_id, f.thread_id)
    } catch (e) {
      ctx.log.warn('job not stopped', { job: f.wake_id, error: (e as Error).message })
      r = { ok: false, code: 'internal', text: "Talos couldn't stop this job. Try again." }
    }
    ctx.session.recordResult(f.control_id, r)
    return
  }
  cancelling.add(f.control_id)
  try {
    const r = ctx.schedules
      ? await ctx.schedules.wakeMe.cancel(f.wake_id, 'owner')
      : { ok: false, text: 'Schedules are not running on the main bridge, so the wake could not be canceled.' }
    ctx.session.recordResult(f.control_id, { ok: r.ok, text: r.text })
  } catch (e) {
    ctx.session.recordResult(f.control_id, {
      ok: false,
      text: `The wake could not be canceled: ${(e as Error).message}`.slice(0, 300),
    })
  } finally {
    cancelling.delete(f.control_id)
  }
}

/**
 * The owner's tap on a thread's "N messages waiting · Have Main take it" line. The same take as the card's primary button (thread-offers.ts),
 * for the list whose hash the owner saw; refused in plain words when the list changed. The answer is "accepted, Main is taking N" as soon as the
 * take is stamped (nothing awaits Main), so a replay of the frame (or of the control) is answered from the stored result and never takes again;
 * the hand-overs, which can be slow, run on after it and a stop in the middle is finished by the next start.
 */
function mainTake(ctx: BridgeContext, f: Of<'thread.session.control'>): { ok: boolean; text: string } {
  if (!ctx.threadOffers)
    return { ok: false, text: 'Waiting messages are not kept on this bridge, so nothing was handed to Main.' }
  try {
    const { ok, text } = ctx.threadOffers.takeFromLine(f.thread_id, f.ids_hash ?? '')
    return { ok, text }
  } catch (e) {
    ctx.log.warn('waiting line take failed', { error: (e as Error).message })
    return {
      ok: false,
      text: 'Talos could not hand the waiting messages to Main. Check the thread before trying again.',
    }
  }
}

async function rewindChat(
  ctx: BridgeContext,
  f: Of<'thread.session.control'>,
  workers: WorkersReader,
  raw: Record<string, unknown>,
) {
  const fail = (text: string) => ctx.session.recordResult(f.control_id, { ok: false, text })
  try {
    if (signedBeforeReset(ctx.store, f.ts)) return ctx.session.recordResult(f.control_id, RESET_REFUSAL)
    const message = f.message_id && ctx.store.getMessage(f.message_id)
    if (!message || message.thread_id !== f.thread_id || message.author !== 'owner' || !message.seq)
      return fail('This message has no saved point to go back to.')
    const main = f.main_rewind
    if (main) {
      if (message.seq !== main.after) return fail(changed)
      if (!ctx.store.kvGet(`ctd:${f.control_id}`)) {
        const refusal = dispatchMainRewind(ctx, f, raw)
        if (refusal) return fail(refusal)
      }
    } else if (readRewindResult(ctx.paths.home, f.thread_id)?.id !== f.control_id) {
      const file = workers.read()
      const entry = file?.threads[f.thread_id]
      if (
        f.thread_id === ctx.config.config.default_thread ||
        !supervisorFresh(file, ctx.clock.now()) ||
        entry?.runtime !== 'sdk'
      )
        return fail('This chat must have its own saved conversation to rewind.')
      writeControl(ctx.paths.home, {
        v: 1,
        action: 'rewind',
        reason: 'control',
        by: 'owner',
        at: new Date(ctx.clock.now()).toISOString(),
        thread_id: f.thread_id,
        message_ids: [message.id],
        control_id: f.control_id,
      })
    }

    const deadline = performance.now() + REWIND_WAKE_MS + 5_000
    do {
      const result = main ? mainRewindResult(ctx, f.control_id) : readRewindResult(ctx.paths.home, f.thread_id)
      if (result?.id === f.control_id) {
        if (result.ok) {
          const after = message.seq
          const notice = async (thread: string, id: string, text: string, through?: number) => {
            if (ctx.store.getMessage(id)) return
            await postSystemNotice(ctx, text, {
              id,
              thread: threadRef(ctx, thread),
              rewindAfterSeq: after,
              ...(through ? { rewindThroughSeq: through } : {}),
              silent: true,
              throwIfUnsent: true,
            })
          }
          await Promise.all([
            notice(f.thread_id, `m_${f.control_id}`, result.text, main?.through),
            ...sharedRewinds(main?.shared ?? [], after).map((t) =>
              notice(
                t.thread_id,
                stableMessageId('rewind', [f.control_id, t.thread_id]),
                'The main chat was rewound. The agent no longer remembers the messages in gray.',
                t.through,
              ),
            ),
          ])
        }
        return ctx.session.recordResult(f.control_id, { ok: result.ok, text: result.text })
      }
      await wait(250)
    } while (performance.now() < deadline)
    return fail('The computer has not confirmed the rewind. Check the chat before trying again.')
  } catch (e) {
    ctx.log.warn('chat rewind result not recorded', { error: (e as Error).message })
    return fail('The rewind could not be confirmed. Check the chat before trying again.')
  }
}
