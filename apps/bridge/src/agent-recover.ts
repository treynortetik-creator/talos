// Owner-signed phone recovery, after Inbound verifies the pinned device and signature.
// Restart goes to the restart request file. Start and Stop go to the live supervisor. Update Mac goes to the Mac app (mac-update.ts).
// The result is recorded by control_id so a replay returns the first answer.
import { join } from 'node:path'
import {
  AGENT_REQUEST_FILE,
  AgentRecoverAction,
  type AgentRequestProofT,
  buildAgentRequestProof,
  ErrorCode,
  type ErrorCodeT,
  type Frame,
  HELPER_RESTART_TEXT,
  MAC_UPDATE_TEXT,
  MacUpdateAction,
  newUlid,
  RECOVER_NEEDS_MAC_TEXT,
  RECOVER_SENT_TEXT,
} from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { writeJsonAtomic } from './fsutil.ts'
import { RESET_REFUSAL, signedBeforeReset } from './history-recover.ts'
import { macUpdateOutcome, withdrawMacUpdateRequest, writeMacUpdateRequest } from './mac-update.ts'
import { say } from './owner-words.ts'
import { pressedAt } from './phone-clock.ts'
import { refusalOf } from './restart-refusal.ts'
import { restartedSince } from './restart-since.ts'
import { isStopping, refuseWhenStopping } from './stopping.ts'
import { replaceControl, stoppedAfter } from './supervisor/control-file.ts'
import { supportsPhoneMainControl } from './supervisor/lock.ts'

type Of<T extends Frame['type']> = Extract<Frame, { type: T }>
type Result = { ok: boolean; code?: ErrorCodeT; text: string }

/** How far before the owner's signed tap the relay's received_at may read and still be believed (clock drift between phone and relay). */
const RELAY_SKEW_MS = 3_000
const KEEP_RESULTS = 100
const INDEX_KEY = 'arc:index'
const key = (controlId: string) => `arc:${controlId}`

export { AGENT_REQUEST_FILE }

/**
 * Writes the request the Mac app acts on, in the one shape it reads (AgentRequest.swift): the phone's button and the
 * `restart_main` tool both come through here, so the two can never drift. Atomic, mode 0600. Throws when the write failed.
 * `proof` is the phone's only (`buildAgentRequestProof` of the owner's signed frame): the Mac restarts as the owner asked only when it
 * verifies that itself. Nothing in the file says who asked; a request without a proof gets the Mac's restart check.
 */
export function writeAgentRequest(
  home: string,
  controlId: string,
  nowMs: number,
  from: { proof?: AgentRequestProofT; byThread?: string; why?: string } = {},
): void {
  const why = from.why === undefined ? '' : agentRequestWhy(from.why)
  writeJsonAtomic(join(home, AGENT_REQUEST_FILE), {
    v: 1,
    control_id: controlId,
    action: 'restart',
    ts: nowMs,
    ...(from.proof ? { proof: from.proof } : {}),
    ...(from.byThread ? { by_thread: from.byThread } : {}),
    ...(why ? { why } : {}),
  })
}

/**
 * `why` as the request file carries it: letters, digits, spaces and plain punctuation only (anything else becomes a space: no
 * markup, tags, control or invisible characters), one line, at most 80 characters. The Mac app makes it plain again when it
 * reads it (AgentRequest.plainText): the file is not proof of who wrote it.
 */
export function agentRequestWhy(s: string): string {
  return s
    .normalize('NFC')
    .replace(/[^\p{L}\p{N} .,:;!?'()\-/]|\p{M}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .trim()
}

function stored(ctx: BridgeContext, controlId: string): Of<'agent.recover.result'> | 'pending' | undefined {
  const raw = ctx.store.kvGet(key(controlId))
  if (!raw) return undefined
  if (raw === 'pending') return raw
  try {
    return JSON.parse(raw) as Of<'agent.recover.result'>
  } catch {
    return undefined
  }
}

function send(ctx: BridgeContext, frame: Of<'agent.recover.result'>): void {
  ctx.transport
    .sendDurable(frame)
    .catch((e) => ctx.log.warn('agent recover result not sent', { error: (e as Error).message }))
}

/** The stored result in a new envelope (its first id was acked): same control id and outcome. */
function fresh(ctx: BridgeContext, s: Of<'agent.recover.result'>): Of<'agent.recover.result'> {
  return { ...s, id: newUlid(), ts: new Date(ctx.clock.now()).toISOString() }
}

function record(ctx: BridgeContext, controlId: string, r: Result): void {
  const frame: Of<'agent.recover.result'> = {
    v: 1,
    type: 'agent.recover.result',
    id: newUlid(),
    ts: new Date(ctx.clock.now()).toISOString(),
    control_id: controlId,
    ok: r.ok,
    ...(r.code && ErrorCode.safeParse(r.code).success ? { code: r.code } : {}),
    text: r.text,
    at: new Date(ctx.clock.now()).toISOString(),
  }
  ctx.store.kvSet(key(controlId), JSON.stringify(frame))
  let ids: string[] = []
  try {
    ids = JSON.parse(ctx.store.kvGet(INDEX_KEY) ?? '[]') as string[]
  } catch {
    ids = []
  }
  ids.push(controlId)
  while (ids.length > KEEP_RESULTS) {
    const old = ids.shift()
    if (old) ctx.store.kvDelete(key(old))
  }
  ctx.store.kvSet(INDEX_KEY, JSON.stringify(ids))
  send(ctx, frame)
}

/** A replayed frame whose first run already finished: the stored result goes out again. */
export function resendAgentRecover(ctx: BridgeContext, controlId: string): void {
  const s = stored(ctx, controlId)
  if (s && s !== 'pending') send(ctx, fresh(ctx, s))
}

/**
 * `raw` is the frame as received, the object Inbound verified the owner's signature over (never the parsed `f`): the proof is made from it.
 * `finish` consumes the frame once the result is recorded.
 */
export async function onAgentRecover(
  ctx: BridgeContext,
  f: Of<'agent.recover'>,
  raw: Record<string, unknown>,
  receivedAt: number,
  finish: () => void,
): Promise<void> {
  const previous = stored(ctx, f.control_id)
  if (previous) {
    if (previous === 'pending') {
      record(ctx, f.control_id, {
        ok: false,
        text: 'The bridge restarted and could not confirm this Main request. Check Main before trying again.',
      })
    } else send(ctx, fresh(ctx, previous))
    finish()
    return
  }
  // the history was reset after the owner signed this: whether it already ran is unknown, so it does not run
  if (signedBeforeReset(ctx.store, f.ts)) {
    record(ctx, f.control_id, RESET_REFUSAL)
    finish()
    return
  }
  if (MacUpdateAction.safeParse(f.action).success) {
    passMacUpdate(ctx, f, raw)
    finish()
    return
  }
  // Restoring is done at the Mac. An old app's restore_last_good (or any unknown action) is refused in words, no file.
  const parsed = AgentRecoverAction.safeParse(f.action)
  if (!parsed.success) {
    record(ctx, f.control_id, { ok: false, code: 'bad_frame', text: RECOVER_NEEDS_MAC_TEXT })
    finish()
    return
  }
  // The file first, then the record and the one result: a write that failed must never have said ok.
  let text = RECOVER_SENT_TEXT
  try {
    if (parsed.data === 'restart') {
      if (restartedSince(ctx.paths.home, f.ts, ctx.clock.now())) {
        record(ctx, f.control_id, { ok: false, code: 'control_stale', text: HELPER_RESTART_TEXT.superseded })
        finish()
        return
      }
      const proof = buildAgentRequestProof(raw)
      ctx.store.kvSet(key(f.control_id), 'pending')
      writeAgentRequest(ctx.paths.home, f.control_id, ctx.clock.now(), proof ? { proof } : {})
    } else {
      if (!supportsPhoneMainControl(ctx)) {
        record(ctx, f.control_id, {
          ok: false,
          text: 'Phone control needs a running supervisor and a bridge that stays online when Main stops.',
        })
        finish()
        return
      }
      // Reserve the signed tap before publishing. A crash between the write and its result
      // must never replay an old Start over a newer Stop.
      const stamp = Date.parse(f.ts)
      const last = Number(ctx.store.kvGet('main-control:last-ts') ?? 0)
      if (stamp <= last || ctx.clock.now() - stamp > 5 * 60_000) {
        record(ctx, f.control_id, {
          ok: false,
          text: 'This Main request has expired or was already received. Try again.',
        })
        finish()
        return
      }
      // A Start counts from when the owner pressed it, so one that was delayed past a later Stop on the Mac is refused (#720).
      // pressedAt takes that from the signed time, never from an arrival. The relay's stamp may move it EARLIER still, but it is
      // unsigned and its clock may be off, so it counts only when it is plausible: the relay cannot have received the tap before
      // the owner signed it (less RELAY_SKEW_MS for clock drift between phone and relay). A Stop is stamped with the bridge's
      // own receipt, and the Stop marker is written at claim time (applyControl), so no other clock can backdate those.
      const relayAt = Date.parse((raw.relay as { received_at?: string } | undefined)?.received_at ?? '')
      const relayPlausible = Number.isFinite(relayAt) && relayAt >= stamp - RELAY_SKEW_MS
      const requestedAt =
        parsed.data === 'start'
          ? Math.min(pressedAt(ctx, f.device_id, stamp, receivedAt), relayPlausible ? relayAt : receivedAt)
          : receivedAt
      if (parsed.data === 'start' && stoppedAfter(ctx.paths.home, requestedAt)) {
        record(ctx, f.control_id, {
          ok: false,
          text: 'Main stayed stopped because a newer Stop is standing. If you still want Main running, wait a minute and press Start again. If that keeps failing, set the date and time to automatic on this device and on the computer Main runs on.',
        })
        finish()
        return
      }
      refuseWhenStopping(ctx)
      ctx.store.db
        .transaction(() => {
          ctx.store.kvSet(key(f.control_id), 'pending')
          ctx.store.kvSet('main-control:last-ts', String(stamp))
        })
        .immediate()
      let outcome: Awaited<ReturnType<typeof replaceControl>>
      try {
        // Last word wins and nothing waits: this frame is a barrier on the inbound lanes. The stop check runs under the lock,
        // so a bridge that began closing while we waited for it publishes nothing.
        outcome = await replaceControl(ctx.paths.home, parsed.data, requestedAt, () => refuseWhenStopping(ctx))
      } catch (e) {
        if (isStopping(e)) {
          // nothing was published: give the reservation back so the relay's replay on the next bridge can run it
          try {
            ctx.store.kvDelete(key(f.control_id))
            ctx.store.kvSet('main-control:last-ts', String(last))
          } catch {
            // the store is already closing
          }
        }
        throw e
      }
      if (outcome === 'busy') {
        record(ctx, f.control_id, { ok: false, text: 'Another supervisor request is pending. Try again.' })
        finish()
        return
      }
      const doing = `${parsed.data === 'stop' ? 'Stopping' : 'Starting'} your main agent.`
      text = outcome === 'replaced' ? `${doing} This replaces your earlier request.` : doing
    }
  } catch (e) {
    if (isStopping(e)) throw e
    ctx.log.warn('agent request not written', { error: (e as Error).message })
    record(ctx, f.control_id, {
      ok: false,
      code: 'internal',
      text: say({
        mac: 'Your Mac could not be asked. Try again.',
        linux: 'Your computer could not be asked. Try again.',
      }),
    })
    finish()
    return
  }
  record(ctx, f.control_id, { ok: true, text })
  if (parsed.data === 'restart') followRefusal(ctx, f.control_id)
  finish()
}

/** How long after "sent" the Mac's refusal is still looked for, and how often (the app reads the request about once a second). */
export const REFUSAL_FOLLOW_MS = 15_000
const REFUSAL_LOOK_MS = 500

/**
 * The first answer of a restart is only "sent to your Mac, which decides". When the Mac then refuses (the owner stopped the agent there,
 * or the last restart was under two minutes ago) it writes that into its status file and nothing else reaches the phone, which would
 * read the agent's next drop as this restart. So the refusal is looked for here and sent as a second result for the same request:
 * the phone then says why and no longer waits for a restart. A taken request that is not refused restarts the agent, which ends this
 * bridge, so nothing more is sent then.
 */
function followRefusal(ctx: BridgeContext, controlId: string): void {
  const until = ctx.clock.now() + REFUSAL_FOLLOW_MS
  const look = () => {
    if (ctx.closing) return
    const no = refusalOf(ctx.paths.home, controlId)
    if (no) {
      const first = stored(ctx, controlId)
      if (first && first !== 'pending') {
        const frame: Of<'agent.recover.result'> = {
          ...fresh(ctx, first),
          ok: false,
          code: 'control_stale',
          text: HELPER_RESTART_TEXT[no],
        }
        ctx.store.kvSet(key(controlId), JSON.stringify(frame))
        send(ctx, frame)
      }
      return
    }
    if (ctx.clock.now() < until) ctx.clock.setTimeout(look, REFUSAL_LOOK_MS)
  }
  ctx.clock.setTimeout(look, REFUSAL_LOOK_MS)
}

/** "Update Mac" or its Cancel: written for the Mac app, which checks the owner's signature itself. Its no is sent as a second result. */
function passMacUpdate(ctx: BridgeContext, f: Of<'agent.recover'>, raw: Record<string, unknown>): void {
  const home = ctx.paths.home
  const no = (text: string) => record(ctx, f.control_id, { ok: false, text })
  const proof = buildAgentRequestProof(raw)
  if (!proof || !f.update_version) {
    no(MAC_UPDATE_TEXT.not_ready)
    return
  }
  try {
    const action = MacUpdateAction.parse(f.action)
    writeMacUpdateRequest(home, { controlId: f.control_id, action, nowMs: ctx.clock.now(), proof })
  } catch (e) {
    ctx.log.warn('mac update request not written', { error: (e as Error).message })
    no(MAC_UPDATE_TEXT.no_answer)
    return
  }
  record(ctx, f.control_id, { ok: true, text: MAC_UPDATE_TEXT.taken })
  const until = ctx.clock.now() + REFUSAL_FOLLOW_MS
  const look = () => {
    if (ctx.closing) return
    let outcome = macUpdateOutcome(home, f.control_id)
    if (!outcome && ctx.clock.now() >= until) {
      // nobody took it: it is taken back, so that "nothing was changed" stays true. Gone already: the app has it and may be updating.
      if (!withdrawMacUpdateRequest(home, f.control_id)) return
      outcome = 'no_answer'
    }
    if (outcome === 'taken') return
    if (outcome) return no(MAC_UPDATE_TEXT[outcome])
    ctx.clock.setTimeout(look, REFUSAL_LOOK_MS)
  }
  ctx.clock.setTimeout(look, REFUSAL_LOOK_MS)
}
