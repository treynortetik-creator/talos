// A `peer.message` frame: a message another install of the owner sent to this one (linked agents). The relay checked the
// signature, the body and the caps; this Mac checks that the connection is still its own, works out the chain from its own
// records, and hands the text to the main session as outside data. It approves nothing and wakes no phone.
import { PEER_CHAIN_MAX } from '@talos-app/protocol'
import { defaultThreadRef, postSystemNotice } from './context.ts'
import { replayRequestFrame } from './frames-out.ts'
import type { Inbound } from './inbound.ts'
import type { Item, Of } from './inbound-shared.ts'
import { inboxRef } from './main-wake/wiring.ts'
import { landFleet } from './peer/fleet-arrival.ts'
import { landFleetStatus } from './peer/fleet-follower.ts'
import { peerMessageNotification } from './peer/notify.ts'
import { inboundPeerByConn, PEER_ROTATE_GRACE_MS, readInboundPeersChecked } from './peer/records.ts'
import { deletePeerSecretFile } from './peer/secret-file.ts'
import { glimpse } from './peer/service.ts'

/** The most held frame ids kept; past it the oldest is forgotten and waits for the next reconnect like any frame the relay still has. */
const HELD_MAX = 500
/** The relay takes at most this many ids in one replay.request. */
const REPLAY_IDS_MAX = 200

const LIST_UNREADABLE_NOTICE =
  'A message from a linked agent is waiting: Talos cannot read its list of linked agents (peers-inbound.json). Repair that file within 7 days, keeping every entry, and the message arrives by itself. Do not delete it: Talos would then forget those agents and drop the message.'

export const peerFrames = {
  /**
   * Called on each poll. Once peers-inbound.json reads again, asks the relay once for the frames held while it did not (the relay
   * only re-sends on a reconnect otherwise: the frame was acked `delivered`). An id leaves the set when its request went out, so a
   * relay that no longer has it is not asked again; with the link down nothing is sent and the ids stay for the next poll.
   */
  retryHeld(this: Inbound) {
    const { ctx } = this
    if (ctx.closing || (!this.heldPeerFrames.size && !this.peerListTold)) return
    if (readInboundPeersChecked(ctx.env.home) === undefined) return
    this.peerListTold = false // readable again: a new spell is told again
    const ids = [...this.heldPeerFrames].filter((id) => !ctx.store.hasSeen(id) && !this.inflight.has(id))
    for (const id of this.heldPeerFrames) if (!ids.includes(id)) this.heldPeerFrames.delete(id)
    for (let i = 0; i < ids.length; i += REPLAY_IDS_MAX) {
      const chunk = ids.slice(i, i + REPLAY_IDS_MAX)
      if (!ctx.transport.sendEphemeral(replayRequestFrame(ctx.clock.now(), chunk))) return // link down: keep the rest
      for (const id of chunk) this.heldPeerFrames.delete(id)
    }
  },

  async onPeerMessage(this: Inbound, it: Item, f: Of<'peer.message'>) {
    const { ctx } = this
    const svc = ctx.peers
    const known = inboundPeerByConn(ctx.env.home, f.conn_id)
    if (svc && known === undefined) {
      // peers-inbound.json cannot be read now: unknown, not "no such connection". Not consumed, so the relay keeps the frame. It
      // comes back at the next reconnect, or sooner: the id is kept and retryHeld asks for it on the poll after the file reads.
      ctx.log.warn('peer message held: peers-inbound.json cannot be read now', { conn: f.conn_id })
      this.inflight.delete(it.frame.id)
      this.heldPeerFrames.add(it.frame.id)
      this.reAsk.settle(it.frame.id) // one asker per frame: this hold asks from now on
      if (this.heldPeerFrames.size > HELD_MAX)
        this.heldPeerFrames.delete(this.heldPeerFrames.values().next().value as string)
      if (!this.peerListTold) {
        this.peerListTold = true // once per spell: no file contents in the notice
        void postSystemNotice(ctx, LIST_UNREADABLE_NOTICE, { thread: inboxRef(ctx) }).catch((e) => {
          this.peerListTold = false // not posted: the next held message tries again
          ctx.log.warn('peer list notice not posted', { error: (e as Error).message })
        })
      }
      return
    }
    this.peerListTold = false
    // A revoke can leave a frame the Mac already had: consumed, never shown.
    if (!svc || !known) {
      ctx.log.info('peer message for a connection this install does not have; dropped', { conn: f.conn_id })
      return this.done(it)
    }
    const { msg } = f
    const peer = known.name
    const on = svc.ledger.get(msg.id)
    if (on && (on.dir !== 'in' || on.peer !== peer)) {
      // an id this install already has for another peer, or one of its own outbound ids: never a message, and it marks nothing
      ctx.log.warn('peer message id already used by another record; dropped', {
        peer,
        record_dir: on.dir,
        record_peer: on.peer,
      })
      return this.done(it)
    }
    const had = on
    if (had?.emitted) return this.done(it) // the same message again (a replay under a fresh frame id)
    const answered = msg.in_reply_to ? svc.ledger.find(msg.in_reply_to, 'out', peer) : undefined
    const chain = Math.max(msg.chain, answered ? answered.chain + 1 : 0)
    if (chain > PEER_CHAIN_MAX) {
      ctx.log.warn('peer message over the chain limit; dropped', { peer, chain })
      await svc.row(
        `A message from ${peer} was dropped: this exchange has gone back and forth too many times.`,
        undefined,
        `${peer} → Talos`,
      )
      return this.done(it)
    }
    if (!had)
      svc.ledger.record({
        id: msg.id,
        peer,
        dir: 'in',
        label: msg.label ?? null,
        chain,
        in_reply_to: msg.in_reply_to ?? null,
        at: ctx.clock.now(),
      })
    if (msg.kind === 'fleet') {
      // a fleet message goes to the fleet lead's thread as trust=agent (fleet-arrival.ts), never to Main as outside text
      await landFleet(ctx, svc, { peer, msg, ts: f.received_at, replay: had !== undefined, chain })
    } else if (msg.kind === 'fleet_status') {
      // a job-status request or report: read-only, shown to nobody, and no thread is woken (fleet-follower.ts)
      landFleetStatus(ctx, svc, { peer, msg })
    } else {
      const thread = defaultThreadRef(ctx)
      // the row once, tied to the row really being posted (on disk, in the ledger): a retry after a failed hand-over must not repeat
      // it, and a first try whose row did not post gets it on a later one
      if (!svc.ledger.rowPosted(msg.id)) {
        const posted = await svc.row(
          `From ${peer}${msg.label ? ` (${msg.label})` : ''}: ${glimpse(msg.text)}`,
          msg.label,
          `${peer} → Talos`,
          thread,
        )
        if (posted) svc.ledger.markRowPosted(msg.id)
      }
      await ctx.emit(peerMessageNotification({ thread, peer, msg, chain, ts: f.received_at }))
    }
    svc.ledger.markEmitted(msg.id)
    // The first message of this connection has arrived: the creator's secret file (an agent run of `peer create`) has done its job.
    // After a `peer rotate` the old secret works for 24 hours, so a message inside that window may still be signed with it and
    // proves nothing: the file stays until the first message after it (peer/records.ts SecretFileMark).
    try {
      const mark = known.secret_file
      const grace = mark?.kind === 'rotate' && ctx.clock.now() < mark.at + PEER_ROTATE_GRACE_MS
      if (!grace && deletePeerSecretFile(ctx.env.home, peer))
        ctx.log.info('peer secret file deleted after the first message', { peer })
    } catch (e) {
      ctx.log.warn('peer secret file not deleted', { peer, error: (e as Error).message })
    }
    this.done(it)
  },
}
