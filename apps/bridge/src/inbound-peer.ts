// A `peer.message` frame: a message another install of the owner sent to this one (linked agents). The relay checked the
// signature, the body and the caps; this Mac checks that the connection is still its own, works out the chain from its own
// records, and hands the text to the main session as outside data. It approves nothing and wakes no phone.
import { PEER_CHAIN_MAX } from '@talos-app/protocol'
import { defaultThreadRef } from './context.ts'
import { replayRequestFrame } from './frames-out.ts'
import type { Inbound } from './inbound.ts'
import { MAIN_LANE } from './inbound-lanes.ts'
import type { Item, Of } from './inbound-shared.ts'
import { landFleet } from './peer/fleet-arrival.ts'
import { landFleetStatus } from './peer/fleet-follower.ts'
import { tellListTrouble } from './peer/list-trouble.ts'
import { peerMessageNotification } from './peer/notify.ts'
import { damageIn, type InboundPeer, inboundPeerByConn, PEER_ROTATE_GRACE_MS, readInboundList } from './peer/records.ts'
import { deletePeerSecretFile } from './peer/secret-file.ts'
import { glimpse } from './peer/service.ts'

/** The most held messages kept in memory, and the most ids kept after that; past it the oldest is forgotten and waits for the next reconnect like any frame the relay still has. */
const HELD_MAX = 500
/** The relay takes at most this many ids in one replay.request. */
const REPLAY_IDS_MAX = 200
/** Most frame ids kept in `marks`: a mark is dropped when its message is handled. */
const MARKS_MAX = 2000

/**
 * Per bridge. `marks`: frame ids of messages that were held (or that waited behind one, or were asked for again after a spill): the owner
 * may have removed that agent meanwhile, so before such a message is handed over the relay's own list must still have its connection. A
 * message that was never held is not in it and costs no relay call. `conn`: the connection of each id in heldPeerFrames (an id put there
 * without one, by a test, waits for a whole list). `asked`: the ids of each connection the relay was asked for and that have not come back; until
 * they do, or until the next ask, a new message of that connection waits behind them like a spilled one. `forgot`: the forgotten ids of this episode were logged.
 */
type HoldState = { marks: Set<string>; conn: Map<string, string>; asked: Map<string, Set<string>>; forgot: boolean }
const states = new WeakMap<object, HoldState>()
const holdState = (i: Inbound): HoldState => {
  const have = states.get(i)
  if (have) return have
  const s: HoldState = { marks: new Set(), conn: new Map(), asked: new Map(), forgot: false }
  states.set(i, s)
  return s
}
function mark(i: Inbound, id: string): void {
  const { marks } = holdState(i)
  marks.add(id)
  if (marks.size > MARKS_MAX) marks.delete(marks.values().next().value as string)
}
/** An id leaves heldPeerFrames. */
function forget(i: Inbound, id: string): void {
  i.heldPeerFrames.delete(id)
  holdState(i).conn.delete(id)
}
/** A held message is let go and only its id is kept: the relay still has it (not consumed). */
function moveToIds(i: Inbound, id: string, conn: string): void {
  i.heldPeers.delete(id)
  i.inflight.delete(id)
  i.heldPeerFrames.add(id)
  holdState(i).conn.set(id, conn)
  i.reAsk.settle(id) // one asker per frame: this hold asks from now on
}

export const peerFrames = {
  /**
   * Called on each poll. A message held in memory (heldPeers) is tried by retryHeldPeers; this asks the relay once for the ids that did
   * not fit there (HELD_MAX), when their connection can be told (the relay only re-sends on a reconnect otherwise: the frame was acked
   * `delivered`). One agent's damaged entry holds back only the ids that may be its own. An id leaves the set when its request went out,
   * so a relay that no longer has it is not asked again; with the link down nothing is sent and the ids stay for the next poll.
   */
  retryHeld(this: Inbound) {
    const { ctx } = this
    if (ctx.closing || !this.heldPeerFrames.size) return
    const list = readInboundList(ctx.env.home)
    if (!list) return // asked for now they would only be held again
    const st = holdState(this)
    st.asked.clear() // an answer that did not come by the next ask is not waited for any longer
    const whole = damageIn(list).length === 0
    const ids: string[] = []
    for (const id of [...this.heldPeerFrames]) {
      const conn = st.conn.get(id)
      if (ctx.store.hasSeen(id) || this.inflight.has(id)) forget(this, id)
      else if (whole || (conn !== undefined && inboundPeerByConn(ctx.env.home, conn) !== undefined)) ids.push(id)
    }
    for (let i = 0; i < ids.length; i += REPLAY_IDS_MAX) {
      const chunk = ids.slice(i, i + REPLAY_IDS_MAX)
      if (!ctx.transport.sendEphemeral(replayRequestFrame(ctx.clock.now(), chunk))) return // link down: keep the rest
      for (const id of chunk) {
        const conn = st.conn.get(id)
        if (conn !== undefined) st.asked.set(conn, (st.asked.get(conn) ?? new Set()).add(id))
        mark(this, id)
        forget(this, id)
      }
    }
    if (!this.heldPeerFrames.size) st.forgot = false
  },

  /**
   * Every message joins the held ones and is taken from there, so it can never pass an older one. Runs only where its frame's lane plan
   * puts it (inbound-lanes.ts) or in retryHeldPeers' place on the lanes: two runs at a time would hand a message over twice.
   */
  async onPeerMessage(this: Inbound, it: Item, f: Of<'peer.message'>) {
    const st = holdState(this)
    this.heldPeers.set(it.frame.id, it)
    // Older messages of this connection are only ids: this one is an id too, so it is asked for behind them.
    const on = st.asked.get(f.conn_id)
    on?.delete(it.frame.id) // an asked one is back
    if (on?.size === 0) st.asked.delete(f.conn_id)
    const behind = st.asked.has(f.conn_id) || [...this.heldPeerFrames].some((id) => st.conn.get(id) === f.conn_id)
    if (!st.marks.has(it.frame.id) && behind) moveToIds(this, it.frame.id, f.conn_id)
    else if (await this.releaseHeldPeers()) peerFrames.retryHeldPeers.call(this) // one that was held waits for the relay's list
    peerFrames.spillHeldPeers.call(this)
    // Not consumed, so the relay keeps the frame too (a restart gets it again).
    const damaged = this.ctx.peers && inboundPeerByConn(this.ctx.env.home, f.conn_id) === undefined
    if (damaged && (this.heldPeers.has(it.frame.id) || this.heldPeerFrames.has(it.frame.id)))
      this.ctx.log.warn('peer message held: peers-inbound.json cannot be read or has a damaged entry', {
        conn: f.conn_id,
      })
  },

  /**
   * At most HELD_MAX messages are kept in memory. The newest ones past that are let go and only their ids are kept: the relay still has
   * them (not consumed) and retryHeld asks for them once their connection can be told. They come behind every message kept here, and a
   * message that arrives for their connection meanwhile is kept as an id too (onPeerMessage).
   */
  spillHeldPeers(this: Inbound) {
    while (this.heldPeers.size > HELD_MAX) {
      const id = [...this.heldPeers.keys()].pop() as string
      moveToIds(this, id, ((this.heldPeers.get(id) as Item).frame as Of<'peer.message'>).conn_id)
    }
    const st = holdState(this)
    while (this.heldPeerFrames.size > HELD_MAX) {
      forget(this, this.heldPeerFrames.values().next().value as string)
      if (!st.forgot) {
        st.forgot = true
        this.ctx.log.warn(
          `more than ${2 * HELD_MAX} linked-agent messages held; the oldest wait for the next reconnect`,
        )
      }
    }
  },

  /**
   * Handles the held messages whose connection can be told now, in the order they came. The others stay held. A message that was held
   * also needs `relay`, the connection ids the relay lists now: one that is not there was removed, and is dropped. Without `relay` it
   * stays held, and so does every later one of its connection. True when something stays held for that reason. `asked`: the held
   * messages the relay's list was asked for; the list says nothing about a message held after that, which is asked about at once, in the next ask.
   */
  async releaseHeldPeers(this: Inbound, relay?: ReadonlySet<string>, asked?: ReadonlySet<string>): Promise<boolean> {
    const { ctx } = this
    const st = holdState(this)
    // The list can be repaired while this runs: once one message of a connection stays, its later ones stay behind it.
    const waiting = new Set<string>()
    let needsRelay = false
    for (const [id, held] of [...this.heldPeers]) {
      if (ctx.closing) return needsRelay
      const f = held.frame as Of<'peer.message'>
      if (waiting.has(f.conn_id)) {
        mark(this, id)
        continue
      }
      // undefined: the list cannot be read, or an entry in it is damaged. Unknown, not "no such connection".
      let known = ctx.peers ? inboundPeerByConn(ctx.env.home, f.conn_id) : null
      if (known === undefined) {
        waiting.add(f.conn_id)
        mark(this, id)
        continue
      }
      if (known && st.marks.has(id)) {
        if (!relay) {
          waiting.add(f.conn_id)
          needsRelay = true
          continue
        }
        if (asked && !asked.has(id)) {
          waiting.add(f.conn_id)
          needsRelay = true
          continue
        }
        if (!relay.has(f.conn_id)) known = null
      }
      if (!this.heldPeers.delete(id)) continue
      st.marks.delete(id)
      await this.guard(held, () => peerFrames.handlePeerMessage.call(this, held, f, known), [held])
    }
    // also when the file was changed and is still damaged: said again
    if (this.heldPeers.size > 0 && !ctx.closing) await tellListTrouble(ctx)
    return needsRelay
  },

  /**
   * The poll's try at the held linked-agent messages. A message that was held first has its connection checked against the relay's list,
   * one call for all of them, off the lanes so other sessions go on while it runs; a relay that cannot answer leaves everything held for
   * a later poll. The release then takes its place like a peer message that arrives now (inbound-lanes.ts): after what is on the queue,
   * then behind every message still waiting on a lane, and never at the same time as another release.
   */
  retryHeldPeers(this: Inbound): void {
    if (this.heldPeers.size === 0 || this.heldRetryQueued) return
    this.heldRetryQueued = true
    const { ctx } = this
    const st = holdState(this)
    const release = (relay?: ReadonlySet<string>, asked?: ReadonlySet<string>) => async () => {
      this.heldRetryQueued = false
      if (ctx.closing) return
      try {
        // one that came after the list was asked for is asked about next, not at the next poll
        if (await this.releaseHeldPeers(relay, asked)) peerFrames.retryHeldPeers.call(this)
      } catch (e) {
        ctx.log.error('held peer messages not retried', { error: (e as Error).message })
      }
    }
    const run = async () => {
      let relay: Set<string> | undefined
      const asked = new Set(this.heldPeers.keys()) // the list is said of these only
      const checks = [...this.heldPeers].some(
        ([id, h]) => st.marks.has(id) && inboundPeerByConn(ctx.env.home, (h.frame as Of<'peer.message'>).conn_id),
      )
      if (checks && ctx.peers) {
        try {
          relay = new Set((await ctx.http.listPeers()).map((p) => p.conn_id))
        } catch (e) {
          ctx.log.warn('linked agents not checked against the relay; held messages wait', {
            error: (e as Error).message,
          })
          this.heldRetryQueued = false
          return
        }
        if (ctx.closing) return // stopping: nothing was consumed, the relay replays it
      }
      // not awaited on the queue: other sessions' frames go on while this waits for a lane
      this.queue = this.queue.then(() => {
        void this.lanes.run([...new Set([MAIN_LANE, ...this.lanes.busyKeys()])], release(relay, asked))
      })
    }
    run().catch((e) => {
      this.heldRetryQueued = false
      ctx.log.error('held peer messages not retried', { error: (e as Error).message })
    })
  },

  async handlePeerMessage(this: Inbound, it: Item, f: Of<'peer.message'>, known: InboundPeer | null) {
    const { ctx } = this
    const svc = ctx.peers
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
