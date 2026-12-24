// Fleet messages: the owner's own machines (each a Talos of its own) talk through the signed peer route, one lead thread to the other
// machine's lead thread. This file holds the rules that need nothing but the database and config, so a thread's own session (a
// separate process) can run them: who may send, over which link, and what is written to the outbox. The live bridge's PeerService
// sends the outbox (service.ts); an arrival is landed by fleet-arrival.ts.
//
// A fleet message is another session's words, never the owner's: trust=agent, and it approves nothing. It crosses only a link the
// owner marked `fleet` (config.json `peers[].fleet`, on both machines), and only from and to the thread marked `fleet_lead`
// (`threads[].session_opts.fleet_lead`). Both marks are the owner's alone at the computer (settings-table.ts).
import {
  type AgentConfigT,
  describePeerCuts,
  FLEET_CHAIN_MAX,
  FleetJobId,
  type FleetModeT,
  newFleetJobId,
  newPeerMessageId,
  PEER_CHAIN_MAX,
  PEER_KIND_FLEET,
  PEER_LABELS,
  type PeerLabelT,
  type PeerMessageT,
  PeerName,
  parsePeerMessage,
  redactForPeer,
} from '@talos-app/protocol'
import { OWNER_AT_PREFIX } from '../agent-quiet.ts'
import type { BridgeContext } from '../context.ts'
import { redact } from '../redact.ts'
import { fleetLeadThread } from './fleet-lead.ts'
import { callerLimit, ownFleetMode } from './fleet-mode.ts'
import { senderFleetMode } from './fleet-session.ts'
import { PeerLedger } from './ledger.ts'
import { relinkLine } from './relink.ts'
import { peerCopyState } from './secret-store.ts'

export { fleetLeadThread }

const SENDER_NAME = 'linked'
const DAY_MS = 24 * 3600_000

/**
 * Where a fleet message lands: the fleet lead, else the thread the owner marked (archived or without a session of its own: Main
 * reads it there), else the default thread. Never nowhere: a message that arrived is handed over, not dropped.
 */
export const fleetLandingThread = (config: AgentConfigT): string =>
  fleetLeadThread(config) ??
  config.threads.find((t) => t.session_opts?.fleet_lead === true)?.id ??
  config.default_thread

export const isFleetLead = (config: AgentConfigT, thread: string | undefined): boolean =>
  thread !== undefined && fleetLeadThread(config) === thread

const ledgers = new WeakMap<BridgeContext, PeerLedger>()
/** The peer ledger of this process: the live bridge's own, or one on the same database for a thread's session. */
export function ledgerOf(ctx: BridgeContext): PeerLedger {
  if (ctx.peers) return ctx.peers.ledger
  let l = ledgers.get(ctx)
  if (!l) {
    l = new PeerLedger(ctx.store.db)
    ledgers.set(ctx, l)
  }
  return l
}

export type FleetSendArgs = {
  /** The thread whose session is calling (its own, proven by the hub: never taken from the call). */
  thread: string | undefined
  machine: string
  type: PeerLabelT
  text: string
  /** RESULT or BLOCK: the job id of the TASK being answered; left out, the oldest open job from that machine. */
  task?: string | undefined
  /** A TASK's mode limit can only be narrowed from this session's own mode, never widened (never taken from the tool call). */
  modeLimit?: FleetModeT | undefined
}
export type FleetSendResult = { ok: boolean; text: string; job?: string; id?: string }

/**
 * Checks and queues one fleet message. Nothing leaves this process: the row is in the outbox and the live bridge sends it (the same
 * signed route, backoff, 24 hours of retries and exactly-once landing as `peer_send`). The size, the daily cap and the chain are the
 * peer ones, read from this install's own records.
 */
export async function queueFleetSend(ctx: BridgeContext, a: FleetSendArgs): Promise<FleetSendResult> {
  ctx.config.refresh()
  const own = a.type === 'TASK' && a.thread ? await senderFleetMode(ctx, a.thread) : undefined
  const no = (text: string): FleetSendResult => ({ ok: false, text })
  ctx.config.refresh()
  const config = ctx.config.config
  if (!isFleetLead(config, a.thread))
    return no('Not sent: fleet_send is for the fleet lead thread only, and this thread is not marked as one.')
  if (!(PEER_LABELS as readonly string[]).includes(a.type))
    return no(`Not sent: type must be one of ${PEER_LABELS.join(', ')}.`)
  if (!PeerName.safeParse(a.machine).success) return no(`Not sent: "${a.machine}" is not a machine name.`)
  const cfg = config.peers.find((p) => p.name === a.machine)
  if (!cfg) return no(`Not sent: "${a.machine}" is not linked to this Talos. The owner links machines at the computer.`)
  if (cfg.fleet !== true)
    return no(`Not sent: the link to ${a.machine} is not a fleet link, so fleet messages do not go over it.`)
  const ledger = ledgerOf(ctx)
  if (ledger.isRevoked(a.machine)) return no(`${a.machine} no longer accepts messages; the owner has to link it again.`)
  if (peerCopyState(ctx.env.home, a.machine) === 'rejected') return no(relinkLine(a.machine))

  // what is answered
  let job: string
  let replyTo: string | undefined
  let chain = 0
  let fromTask = false
  let limit: FleetModeT | undefined
  let open: NonNullable<Parameters<PeerLedger['queue']>[3]>
  const now = ctx.clock.now()
  const id = newPeerMessageId()
  if (a.type === 'TASK') {
    if (a.task !== undefined)
      return no(
        'Not sent: task is only for a RESULT or BLOCK that answers a job. For more work on an earlier job, send the TASK without task and name that job in its text; it gets a job id of its own.',
      )
    // a mode that cannot be read is never guessed at, so nothing is recorded or sent
    const policy = ownFleetMode(ctx)
    if (!policy) {
      ctx.log.warn('fleet TASK not sent', { unread: 'launch policy' })
      return no(
        "Not sent: Talos couldn't read how your main agent is set to start, so it can't tell the other machine what this job may do. Tell the owner.",
      )
    }
    if (!own?.mode) {
      ctx.log.warn('fleet TASK not sent', { unread: 'session mode', step: own?.missed })
      return no(
        "Not sent: Talos couldn't tell which permission mode this session runs in. Try again in a moment; if it stays like this, tell the owner.",
      )
    }
    limit = callerLimit(policy, own.mode, a.modeLimit)
    // A TASK sent while working on a fleet message carries that message's chain plus one: the latest one that reached this thread
    // since the owner last spoke in it. One past FLEET_CHAIN_MAX is refused, so an A to B to A loop stops.
    const ownerAt = Number(ctx.store.kvGet(`${OWNER_AT_PREFIX}${a.thread}`))
    const working = ledger.latestFleetSpoke(a.thread as string, Number.isFinite(ownerAt) ? ownerAt : 0)
    if (working) {
      chain = working.chain + 1
      fromTask = true
      if (chain > FLEET_CHAIN_MAX)
        return no(
          `Not sent: this exchange has gone back and forth ${working.chain} times between machines (the limit is ${FLEET_CHAIN_MAX}); ask the owner.`,
        )
    }
    job = newFleetJobId()
    open = {
      job,
      thread: a.thread as string,
      open: { job, dir: 'out', peer: a.machine, msg_id: id, thread: a.thread as string, label: 'TASK', at: now },
    }
  } else {
    if (a.task !== undefined && !FleetJobId.safeParse(a.task).success)
      return no('Not sent: task is not a fleet job id.')
    const asked = a.task === undefined ? ledger.oldestOpenJobFrom(a.machine, a.thread) : ledger.job(a.task, 'in')
    if (!asked)
      return no(
        a.task === undefined
          ? `Not sent: ${a.machine} has no open job waiting for an answer.`
          : `Not sent: ${a.task} is not a job that ${a.machine} gave this machine.`,
      )
    if (asked.peer !== a.machine)
      return no(`Not sent: that job came from ${asked.peer}. An answer goes back to ${asked.peer} only.`)
    if (asked.answered_at !== null) return no(`Not sent: job ${asked.job} was already answered (${asked.answer}).`)
    if (asked.answer_msg !== null)
      return no(`Not sent: an answer to job ${asked.job} is already on its way to ${a.machine}.`)
    job = asked.job
    replyTo = asked.msg_id
    chain = (ledger.get(asked.msg_id)?.chain ?? 0) + 1
    fromTask = true
    if (chain > PEER_CHAIN_MAX)
      return no('Not sent: this exchange has gone back and forth too many times; ask the owner.')
    open = { job, thread: a.thread as string, answers: a.type }
  }

  // the redact pass, then the message's own limits on what is left (8 KB, no control or bidi characters)
  const { text: redacted, cuts } = redactForPeer(a.text, { userHome: ctx.env.userHome, appHome: ctx.paths.home })
  const hidden = cuts.length
  const parsed = parsePeerMessage({
    v: 1,
    id,
    from: SENDER_NAME,
    label: a.type,
    text: redacted,
    ...(replyTo ? { in_reply_to: replyTo } : {}),
    chain,
    from_peer_task: fromTask,
    sent_at: new Date(now).toISOString(),
    kind: PEER_KIND_FLEET,
    job,
    // the caller's mode limit rides with the TASK only; the receiver can only narrow it (fleet-mode.ts)
    ...(limit ? { mode_limit: limit } : {}),
  })
  if (!parsed.success) return no(`Not sent: ${parsed.error.issues[0]?.message ?? 'the message is not valid'}.`)

  // the sender's daily cap: the peer one, counted with `peer_send`'s messages to the same machine
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS
  if (ledger.sentSince(a.machine, dayStart) >= cfg.daily_cap)
    return no(
      `Not sent: ${cfg.daily_cap} messages to ${a.machine} have gone today (UTC). It resets at 00:00 UTC; tell the owner if it cannot wait.`,
    )

  const queued = ctx.store.db
    .transaction(() => {
      // The timeout sweep or another process can answer between validation and the outbox write.
      if (a.type !== 'TASK') {
        const current = ledger.job(job, 'in')
        if (!current || current.answered_at !== null || current.answer_msg !== null) return false
      }
      ledger.queue(
        { id, peer: a.machine, dir: 'out', label: a.type, chain, in_reply_to: replyTo ?? null, at: now },
        JSON.stringify(parsed.data),
        cfg.url,
        open,
      )
      return true
    })
    .immediate()
  if (!queued) return no(`Not sent: an answer to job ${job} is already queued or sent.`)
  return {
    ok: true,
    job,
    id,
    text: `queued for ${a.machine} (job ${job}, ${id})${hidden ? `; ${describePeerCuts(cuts)}` : ''}`,
  }
}

/**
 * A TASK this machine will not take answers its sender: the job is recorded as held and a BLOCK with the plain reason is queued in
 * one write, so the sender's job ends with the reason instead of waiting for an answer that never comes. Nothing else is handed
 * over. A TASK for a job already held (a replay) is answered once, never twice. The reason carries no path and no secret.
 */
export function refuseFleetTask(
  ctx: BridgeContext,
  a: {
    peer: string
    msg: Pick<PeerMessageT, 'id' | 'job'>
    chain: number
    thread: string
    reason: string
    replay?: boolean
    interrupted?: boolean
  },
  // The sweep already holds the write lock and has checked that this job still needs a BLOCK.
  expiredAt?: number,
): boolean {
  const job = a.msg.job
  const cfg = ctx.config.config.peers.find((p) => p.name === a.peer)
  if (job === undefined || !cfg?.fleet) return false
  const ledger = ledgerOf(ctx)
  const now = expiredAt ?? ctx.clock.now()
  const id = newPeerMessageId()
  const chain = a.chain + 1
  const text = redact(`${a.interrupted ? 'Interrupted' : 'Not taken'}: ${a.reason}.`, {
    userHome: ctx.env.userHome,
    appHome: ctx.paths.home,
  })
  const parsed = parsePeerMessage({
    v: 1,
    id,
    from: SENDER_NAME,
    label: 'BLOCK',
    text,
    in_reply_to: a.msg.id,
    chain,
    from_peer_task: true,
    sent_at: new Date(now).toISOString(),
    kind: PEER_KIND_FLEET,
    job,
  })
  if (!parsed.success) return false
  return ledger.queue(
    { id, peer: a.peer, dir: 'out', label: 'BLOCK', chain, in_reply_to: a.msg.id, at: now },
    JSON.stringify(parsed.data),
    cfg.url,
    {
      job,
      thread: a.thread,
      open:
        expiredAt === undefined
          ? { job, dir: 'in', peer: a.peer, msg_id: a.msg.id, thread: a.thread, label: 'TASK', at: now }
          : undefined,
      refusal: a.replay ? 'replay' : 'new',
    },
  )
}
