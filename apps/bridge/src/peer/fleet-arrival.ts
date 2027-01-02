// A fleet message that arrived (`kind=fleet` in a `peer.message` frame): it lands in the fleet lead's thread and wakes that thread's
// session the way a hand-off wakes a lead (the router decides: router.ts, `fleet`). It is another session's words (trust=agent), never
// the owner's, and it is taken only over a link the owner marked `fleet` on this machine too. The checks use this install's own
// config and records, never the sender's claims. Called by inbound-peer.ts once the id, the connection and the chain are settled.
import { FLEET_CHAIN_MAX, type PeerMessageT } from '@talos-app/protocol'
import { type BridgeContext, defaultThreadRef, threadRef } from '../context.ts'
import { writeThreadWake } from '../router/wake-file.ts'
import type { WorkerStore } from '../worker/store.ts'
import { fleetLandingThread, isFleetLead, refuseFleetTask } from './fleet.ts'
import { fleetLeadThread } from './fleet-lead.ts'
import { landingMode, ownFleetMode } from './fleet-mode.ts'
import { activeFleetMode, receiverMode } from './fleet-session.ts'
import { fleetNotification } from './notify.ts'
import { glimpse, type PeerService } from './service.ts'

/** Lands the message, or drops it with one quiet line saying why. Returns true when it was handed to the lead. */
export async function landFleet(
  ctx: BridgeContext,
  svc: PeerService,
  a: {
    peer: string
    msg: PeerMessageT
    ts: string
    replay: boolean
    chain: number
  },
): Promise<boolean> {
  const { peer, msg } = a
  const drop = async (why: string): Promise<false> => {
    ctx.log.warn('fleet message dropped', { peer, why })
    await svc.row(
      `A fleet message from ${peer} was not taken: ${why}.`,
      undefined,
      `${peer} → Talos`,
      defaultThreadRef(ctx),
    )
    return false
  }
  ctx.config.refresh()
  const config = ctx.config.config
  // the class of the LINK, from this install's own config: a sender cannot make its own link a fleet link
  if (config.peers.find((p) => p.name === peer)?.fleet !== true)
    return drop('this link is not marked as a fleet link on this machine')
  // never dropped for want of a lead: with no session to read it, it lands in Main on the thread the owner marked (or the default one)
  const lead = fleetLandingThread(config)
  const job = msg.job
  const label = msg.label
  if (job === undefined || label === undefined) return drop('it carries no job')
  const ledger = svc.ledger
  const now = ctx.clock.now()
  const thread = threadRef(ctx, lead)
  const note = fleetNotification({ thread, peer, msg: { ...msg, job, label }, ts: a.ts })
  if (label === 'TASK') {
    // an answer may still reach one step past this; a new TASK may not
    if (a.chain > FLEET_CHAIN_MAX) return drop('this exchange has gone back and forth too many times between machines')
    // The caller's mode limit: the job runs at the narrower of it and this machine's own mode, never wider. Checked again here on the
    // value as received (the schema's check is not the only one), before the job is recorded or anything is handed over: fail closed.
    const query = fleetLeadThread(config)
    const active = await activeFleetMode(ctx, query)
    ctx.config.refresh()
    const current = ctx.config.config
    if (current.peers.find((p) => p.name === peer)?.fleet !== true) return drop('the fleet link changed')
    const sameLead = fleetLeadThread(current) === query && fleetLandingThread(current) === lead
    const policy = ownFleetMode(ctx)
    const mode = landingMode(msg.mode_limit, sameLead ? receiverMode(ctx, query, active, policy) : undefined, policy)
    if (!mode.ok) {
      // the sender hears why (a BLOCK its job ends on), not only the owner here
      refuseFleetTask(ctx, { peer, msg, chain: a.chain, thread: lead, reason: mode.reply, replay: a.replay })
      return drop(mode.why)
    }
    const task = { job, dir: 'in' as const, peer, msg_id: msg.id, thread: lead, label, at: now }
    if (!ledger.holdTask(task, note, msg.mode_limit, a.replay)) {
      ctx.log.info('fleet TASK for a job already held; ignored', { peer, job })
      return false
    }
    void svc.drain()
  } else {
    const mine = ledger.job(job, 'out')
    if (!mine || mine.peer !== peer) return drop(`${label} answers a job this machine did not send it`)
    if (mine.answered_at !== null) {
      // A stop after answerJob but before markEmitted can replay an answer that already landed.
      if (a.replay) return false
      return drop(`job ${job} already has an answer`)
    }
    ctx.handsfree?.turns.answered(mine.msg_id, msg.id)
  }
  // another session's words reached this machine: recorded as a lead's hand-off to Main is (worker/handoff.ts), before it is handed
  // over, so the owner-asked gates see it whatever happens next; the emit also sets the outside-text mark (trust.ts noteOutsideText)
  ledger.noteFleetSpoke({ msg_id: msg.id, peer, thread: lead, chain: a.chain, at: now })
  // the row once: a retry after a failed hand-over must not show the owner the same line again, but one that did not get posted is
  // posted on a later try (the mark is on disk, in the ledger, and tied to the row itself, not to the message being recorded)
  if (!ledger.rowPosted(msg.id)) {
    const posted = await svc.row(
      `From ${peer} (fleet ${label}, job ${job}): ${glimpse(msg.text)}`,
      label,
      `${peer} → Talos`,
      thread,
    )
    if (posted) ledger.markRowPosted(msg.id)
  }
  await ctx.emit(note)
  if (label !== 'TASK') ledger.answerJob(job, 'out', label, now)
  return true
}

/** After a verified hello, make unread jobs available even if Main claimed their original route. */
export function wakeFleetLead(ctx: BridgeContext, store: WorkerStore, thread: string): void {
  ctx.config.refresh()
  if (!isFleetLead(ctx.config.config, thread)) return
  const ids = ctx.peers?.ledger.offerTasks(thread, ctx.clock.now()) ?? []
  if (ids.length) writeThreadWake(ctx, store, thread, 'message', ids)
}
