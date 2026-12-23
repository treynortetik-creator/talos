// The socket SchedulesClient (docs/SCHEDULES.md S2.2, S5). Every call is one signed owner frame sent with the same
// ack-or-error wait as card.resolve; none is queued (they need the Mac now). `schedules.list` and `schedule.get` are
// answered with a frame routed to this socket by `request_id`, so those wait for that frame too. A nonsense or newer
// snapshot is "update the app", a bridge without `schedules/1` is "update Talos on your Mac".
import {
  HEARTBEAT_FEATURE,
  HEARTBEAT_TEST_WAIT_MS,
  newUlid,
  parseScheduleSnapshot,
  RESTART_SCHEDULER_ANSWER_MS,
  RESTART_SCHEDULER_FEATURE,
  SCHEDULES_ANSWER_MS,
  SCHEDULES_FEATURE,
  SCHEDULES_FEATURE_V2,
  type ScheduleChangeT,
  type ScheduleDetailT,
  type ScheduleSnapshotT,
  TAKE_OVER_FEATURE,
} from '@talos-app/protocol'
import { NotSentError, TalosClientError } from './client.ts'
import type { SchedulesClient, SchedulesSlice } from './schedulesClient.ts'

export const NO_ANSWER_MS = SCHEDULES_ANSWER_MS
type AnswerType = 'schedules.snapshot' | 'schedule.detail' | 'heartbeat.test_result'
type ListenType = AnswerType | 'ack'

/** A patch the Mac has not acked within NO_ANSWER_MS (20 s); its card may still arrive (`clientRef`). */
export class SlowPatch extends TalosClientError {
  readonly clientRef: string
  constructor(clientRef: string) {
    super('internal', 'no_answer')
    this.name = 'SlowPatch'
    this.clientRef = clientRef
  }
}

/**
 * A strict `schedule.patch` turned away at its root: the relay says "invalid schedule.patch frame at (root)" (code bad_frame), the
 * bridge the same words as one field with no path (code schedule_invalid). Only a key the receiver does not know is refused there:
 * a real problem with the change names its own field.
 */
export function refusedForUnknownField(e: unknown): boolean {
  if (!(e instanceof TalosClientError) || (e.code !== 'bad_frame' && e.code !== 'schedule_invalid')) return false
  if (e.fields?.some((f) => f.path !== '')) return false
  return /schedule\.patch frame at \(root\)/.test([e.message, ...(e.fields ?? []).map((f) => f.message)].join(' '))
}

export type SocketSchedulesDeps = {
  /** Signs, sends and waits for `ack` or `error` (card.resolve's path). The frame may carry its own `id`. */
  sendAndWait(frame: Record<string, unknown>, waitMs?: number): Promise<unknown>
  /** Subscribe to a frame the relay routes back to this socket. */
  on(type: ListenType, cb: (f: Record<string, unknown>) => void): () => void
  getSlice(): SchedulesSlice
  setSlice(next: Partial<SchedulesSlice>): void
  /** The connected bridge's advertised features (`presence.features`), undefined when none were sent. */
  features(): string[] | undefined
  /** What the RELAY supports (`ready.features`). */
  relayFeatures?(): string[] | undefined
  macOnline(): boolean
  /** The app's connection to the relay came back (a reconnect). Returns an unsubscribe. */
  onOnline?(cb: () => void): () => void
  setTimeout?: typeof setTimeout
}

export function createSocketSchedules(d: SocketSchedulesDeps): SchedulesClient {
  const timer = d.setTimeout ?? setTimeout
  const fail = (error: string, code: ConstructorParameters<typeof TalosClientError>[0], message: string) => {
    d.setSlice({ status: 'error', error })
    return new TalosClientError(code, message)
  }
  /**
   * `app_features` is a field the bridge and relay from before schedules/2 do not know, and owner frames are strict objects, so
   * they turn the whole frame away. It goes only when BOTH the bridge and the relay list schedules/2; otherwise the frame is the
   * old one, byte for byte.
   */
  const readsField = (): Record<string, never> | { app_features: string[] } =>
    d.features()?.includes(SCHEDULES_FEATURE_V2) && d.relayFeatures?.()?.includes(SCHEDULES_FEATURE_V2)
      ? { app_features: [SCHEDULES_FEATURE_V2] }
      : {}
  const gate = () => {
    if (!d.macOnline()) throw new TalosClientError('mac_offline', 'Your Mac is offline.')
    const f = d.features()
    if (!f?.includes(SCHEDULES_FEATURE)) throw fail('update_mac', 'scheduler_unavailable', 'Update Talos on your Mac.')
  }

  /** `sendAndWait`, with the relay's silence reported as the Mac's: "Your Mac didn't answer". */
  const wait = async (frame: Record<string, unknown>, waitMs?: number) => {
    try {
      await (waitMs === undefined ? d.sendAndWait(frame) : d.sendAndWait(frame, waitMs))
    } catch (e) {
      // Never sent ("You're offline."): the frame went nowhere, so it is not a Mac that stayed silent.
      if (e instanceof NotSentError) throw e
      if (e instanceof TalosClientError && e.code === 'internal') throw new TalosClientError('internal', 'no_answer')
      throw e
    }
  }

  /** Sends `frame` and waits for the answer frame with the same request_id (and the ack). */
  async function ask<T>(
    type: AnswerType,
    frame: Record<string, unknown>,
    pick: (f: Record<string, unknown>) => T,
    answerMs = NO_ANSWER_MS,
    /** false: a failure is this call's alone and must not turn the whole list into an error page (a Heartbeat test). */
    listWide = true,
    /** true: when the socket reconnects while this is still waiting, ask again with the SAME request_id (see testHeartbeat). */
    askAgainOnReconnect = false,
    /** Aborted: the caller let this request go; it rejects at once and writes nothing to the store. */
    signal?: AbortSignal,
  ): Promise<T> {
    const failed = (error: string, code: ConstructorParameters<typeof TalosClientError>[0], message: string) =>
      listWide && !signal?.aborted ? fail(error, code, message) : new TalosClientError(code, message)
    const reqId = String(frame.request_id)
    let off: () => void = () => {}
    let timeout: ReturnType<typeof setTimeout> | undefined
    const answer = new Promise<T>((resolve, reject) => {
      off = d.on(type, (f) => {
        if (f.request_id !== reqId) return
        try {
          resolve(pick(f))
        } catch (e) {
          reject(e)
        }
      })
      timeout = timer(() => reject(failed('no_answer', 'internal', 'no_answer')), answerMs)
      signal?.addEventListener('abort', () => reject(new TalosClientError('internal', 'abandoned')), { once: true })
    })
    // A dropped socket takes its pending request with it; the relay keeps a Heartbeat test for its owner, so the same
    // request_id from the new socket picks the answer up (and is not run again). A refusal here is not the test's failure.
    let settled = false
    const offOnline = askAgainOnReconnect
      ? (d.onOnline?.(() => {
          if (!settled) void wait(frame).catch(() => {})
        }) ?? (() => {}))
      : () => {}
    try {
      const sent = wait(frame).catch((e: unknown) => {
        // The relay never answered the signed frame at all: same words as a silent Mac.
        if (e instanceof TalosClientError && e.message === 'no_answer')
          throw failed('no_answer', 'internal', 'no_answer')
        throw e
      })
      const [out] = await Promise.all([answer, sent])
      return out
    } finally {
      settled = true
      offOnline()
      off()
      if (timeout) clearTimeout(timeout)
    }
  }

  return {
    async listSchedules(opts) {
      const signal = opts?.signal
      d.setSlice({ status: d.getSlice().snapshot ? 'ready' : 'loading' })
      gate()
      const snapshot = await ask(
        'schedules.snapshot',
        { type: 'schedules.list', request_id: newUlid(), ...readsField() },
        (f) => {
          const r = parseScheduleSnapshot(f.snapshot)
          if (!r.ok)
            throw signal?.aborted
              ? new TalosClientError('internal', r.message)
              : fail(r.reason === 'update_app' ? 'update_app' : 'invalid', 'internal', r.message)
          return r.snapshot
        },
        NO_ANSWER_MS,
        true,
        false,
        signal,
      )
      // let go while it waited: what it found is not written over the list a newer request keeps
      if (signal?.aborted) throw new TalosClientError('internal', 'abandoned')
      d.setSlice({
        snapshot,
        status: 'ready',
        stale: false,
        error: null,
        revs: Object.fromEntries(snapshot.schedules.map((s) => [s.id, `${s.etag}|${s.state_rev}`])),
      })
      return snapshot as ScheduleSnapshotT
    },
    async getSchedule(id, runId) {
      gate()
      const out = await ask(
        'schedule.detail',
        {
          type: 'schedule.get',
          request_id: newUlid(),
          schedule_id: id,
          report_run_id: runId,
          ...readsField(),
        },
        (f) => ({
          detail: f.detail as ScheduleDetailT,
          report: (f.report as { text: string } | null)?.text ?? null,
        }),
      )
      d.setSlice({ details: { ...d.getSlice().details, [id]: out.detail } })
      return out
    },
    async proposeScheduleChange(change: ScheduleChangeT, threadId, opts) {
      gate()
      const attempt = async (formSave: boolean): Promise<{ id: string; saved: boolean }> => {
        const id = newUlid()
        // the Mac applied a Save from the form at once: its ack says so (there is no card)
        let saved = false
        const off = d.on('ack', (f) => {
          if (f.ref === id && f.applied === true) saved = true
        })
        try {
          await wait({
            id,
            type: 'schedule.patch',
            change,
            thread_id: threadId,
            ...(formSave ? { form_save: true } : {}),
          })
        } catch (e) {
          // Slow, not failed: the card the Mac mints late still carries client_ref = this id, so the caller can keep watching
          if (e instanceof TalosClientError && e.message === 'no_answer') throw new SlowPatch(id)
          throw e
        } finally {
          off()
        }
        return { id, saved }
      }
      let r: { id: string; saved: boolean }
      try {
        r = await attempt(opts?.formSave === true)
      } catch (e) {
        // A bridge or relay from before `form_save` turns the whole strict frame away: send the old frame, which shows the card.
        if (opts?.formSave === true && refusedForUnknownField(e)) r = await attempt(false)
        else throw e
      }
      // the bridge answers with a card.create whose payload.client_ref is this frame's id
      return { clientRef: r.id, ...(r.saved ? { saved: true as const } : {}) }
    },
    async runScheduleNow(id, opts) {
      gate()
      await wait({ type: 'schedule.run_now', schedule_id: id, again: opts.again, where: opts.where })
    },
    async controlSchedule(action, id) {
      gate()
      // An older relay turns the frame away, so the relay has to list it. The bridge's hello has no room for another flag (64 is the
      // cap), so an older Mac is found out by its answer: it does not know the action and answers bad_frame.
      if (action === 'restart_scheduler' && !d.relayFeatures?.()?.includes(RESTART_SCHEDULER_FEATURE))
        throw new TalosClientError(
          'scheduler_unavailable',
          'Update your Talos server to restart the scheduler from here.',
        )
      if (action === 'take_over' && !d.relayFeatures?.()?.includes(TAKE_OVER_FEATURE))
        throw new TalosClientError('scheduler_unavailable', 'Update your Talos server to do this from here.')
      const slow = action === 'restart_scheduler' || action === 'take_over'
      try {
        await wait(
          { type: 'schedule.control', action, schedule_id: id },
          slow ? RESTART_SCHEDULER_ANSWER_MS : undefined,
        )
      } catch (e) {
        if (slow && e instanceof TalosClientError) {
          // An older Mac turns the unknown action away as a bad frame: that, and only that, means "update your Mac".
          if (e.code === 'bad_frame')
            throw new TalosClientError(
              'scheduler_unavailable',
              "Your Mac didn't answer. If Talos on your Mac is out of date, update it, then try again.",
            )
          // Silence past the bridge's own worst case: the Mac is slow or busy, and the restart may still land.
          if (e.message === 'no_answer')
            throw new TalosClientError(
              'scheduler_unavailable',
              `Your Mac is slow to answer. ${action === 'take_over' ? 'This' : 'The restart'} may still have worked: check the banner in a minute.`,
            )
        }
        throw e
      }
    },
    async testHeartbeat(config, opts) {
      gate()
      // Both ends have to know the frame: an older Mac would stay silent, an older relay would turn the frame away.
      if (!d.features()?.includes(HEARTBEAT_FEATURE))
        throw new TalosClientError('scheduler_unavailable', 'Update Talos on your Mac to test a heartbeat.')
      if (!d.relayFeatures?.()?.includes(HEARTBEAT_FEATURE))
        throw new TalosClientError('scheduler_unavailable', 'Update your Talos server to test a heartbeat.')
      return ask(
        'heartbeat.test_result',
        {
          type: 'heartbeat.test',
          request_id: newUlid(),
          config,
          window_h: opts.windowH,
          with_agent: opts.withAgent,
        },
        (f) => f.result,
        HEARTBEAT_TEST_WAIT_MS,
        false,
        true,
      )
    },
  }
}
