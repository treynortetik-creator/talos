// Linked agents on the Mac: `peer_send` (the checks, then a durable outbox) and the loop that delivers the outbox to the other
// install's inbox. The text of a message is never logged. Every rule of the loop guard is read from the ledger of what THIS bridge
// received and accepted to send, never from a peer's claims.

import { lookup as dnsLookup } from 'node:dns/promises'
import {
  describePeerCuts,
  isOnTailnet,
  isTailnetName,
  newPeerMessageId,
  PEER_CHAIN_MAX,
  PEER_RETRY_HOURS,
  type PeerLabelT,
  PeerMessageId,
  type PeerMessageT,
  PeerName,
  parsePeerMessage,
  redactForPeer,
  type SecretStore,
  type WorkersFileT,
} from '@talos-app/protocol'
import { BlockedAddressError, createGuardedFetch } from '@talos-app/protocol/guarded-fetch'
import type { Clock } from '../clock.ts'
import { type BridgeContext, defaultThreadRef, postSystemNotice, threadRef } from '../context.ts'
import { runEnded } from '../router/reasons.ts'
import { openSecretStore } from '../secrets/store.ts'
import { WorkersReader } from '../worker/files.ts'
import { cleanHandoffText } from '../worker/handoff.ts'
import { PeerAddressAsk } from './address-ask.ts'
import { refuseFleetTask } from './fleet.ts'
import { FleetFollower, isStatusBody } from './fleet-follower.ts'
import { fleetLeadThread } from './fleet-lead.ts'
import { FLEET_HANDOVER_WINDOW, type FleetJob, PeerLedger } from './ledger.ts'
import { PEER_SECRET_SERVICE, peerSecretAccount } from './records.ts'
import { relinkLine } from './relink.ts'
import { clearPeerCopied, markPeerRejected, peerCopyState, peerScopedStore } from './secret-store.ts'
import { signPeerMessage } from './sign.ts'
import { readOwnTailnetSuffix, type TailnetSuffixReader } from './tailnet.ts'
import { readTaint } from './taint.ts'

const DAY_MS = 24 * 3600_000
/** One try gets this long. */
const TRY_TIMEOUT_MS = 10_000
const BACKOFF_FIRST_MS = 15_000
const BACKOFF_MAX_MS = 30 * 60_000
/** The shortest wait after a daily-cap answer, whatever the relay says (a relay that says 0 must not make a retry every few seconds). */
const CAP_RETRY_MIN_S = 60
/** A receiver's UTC day rolls over at midnight; the retry waits this much past it. */
const MIDNIGHT_SLACK_MS = 30_000
/** A message held because its agent's address changed is looked at again this often (the ask is already on the owner's screen). */
const HOLD_RECHECK_MS = 30 * 60_000
/** The name sent as `from`: shown only, the receiver uses the name of its own connection. */
const SENDER_NAME = 'linked'

export type PeerFetch = (url: string, init: RequestInit) => Promise<Response>
export type PeerServiceOptions = {
  secrets?: SecretStore
  fetch?: PeerFetch
  clock?: Clock
  /** Tests: the name lookup of the real guarded fetch. */
  resolve?: (host: string) => Promise<readonly string[]>
  /** Tests: the owner's own MagicDNS suffix (default: asked of the `tailscale` command). */
  tailnetSuffix?: TailnetSuffixReader
}
export type SendArgs = {
  peer: string
  text: string
  label?: PeerLabelT | undefined
  in_reply_to?: string | undefined
  thread?: ReturnType<typeof threadRef> | undefined
}
export type SendResult = { ok: boolean; text: string }

export const utcDayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS

/** The first ~200 characters as one clean line, for the thread's rows. */
export function glimpse(text: string, max = 200): string {
  const one = cleanHandoffText(text)
  const chars = Array.from(one)
  return chars.length > max ? `${chars.slice(0, max).join('').trimEnd()}…` : one
}

export class PeerService {
  readonly ledger: PeerLedger
  /** Follows the fleet jobs this machine sent until they are answered (fleet-follower.ts). */
  readonly follower: FleetFollower
  private readonly clock: Clock
  private readonly fetchFn: PeerFetch
  private secrets: SecretStore | undefined
  private scoped: SecretStore | undefined
  private timer: unknown = null
  private running = false
  private again = false
  private stopped = false

  constructor(
    private readonly ctx: BridgeContext,
    readonly opts: PeerServiceOptions = {},
  ) {
    this.ledger = new PeerLedger(ctx.store.db)
    this.clock = opts.clock ?? ctx.clock
    this.follower = new FleetFollower({
      db: ctx.store.db,
      ledger: this.ledger,
      now: () => this.clock.now(),
      peer: (name) => this.peerConfig(name),
      lead: () => {
        ctx.config.refresh()
        return fleetLeadThread(ctx.config.config)
      },
      log: ctx.log,
    })
    this.secrets = opts.secrets
    this.fetchFn = opts.fetch ?? guardedWith(opts.resolve, opts.tailnetSuffix ?? readOwnTailnetSuffix)
    ctx.peerAddressAsk = new PeerAddressAsk(ctx, {
      currentUrl: (peer) => this.peerConfig(peer)?.url,
      waiting: (peer, url) => this.ledger.waitingElsewhere(peer, url),
      release: (peer, url) => {
        const n = this.ledger.release(peer, url, this.clock.now())
        void this.drain()
        return n
      },
      refuse: (peer, url) => {
        const n = this.ledger.refuseElsewhere(peer, url)
        if (n > 0) this.ctx.log.info('peer messages refused: address changed', { peer, count: n })
      },
    })
  }

  start(): void {
    this.stopped = false
    try {
      this.expireUnreadTasks()
      this.ledger.prune(this.clock.now())
    } catch (e) {
      this.ctx.log.warn('peer records not pruned', { error: (e as Error).message })
    }
    this.arm()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) this.clock.clearTimeout(this.timer)
    this.timer = null
  }

  private async secretStore(): Promise<SecretStore> {
    this.scoped ??= peerScopedStore(
      this.secrets ?? (await openSecretStore({ home: this.ctx.env.home })),
      this.ctx.env.home,
      { log: (m) => this.ctx.log.info(m) },
    )
    return this.scoped
  }

  private async secretOf(name: string): Promise<string | undefined> {
    return (await this.secretStore()).get(PEER_SECRET_SERVICE, peerSecretAccount(name))
  }

  private peerConfig(name: string) {
    this.ctx.config.refresh()
    return this.ctx.config.config.peers.find((p) => p.name === name)
  }

  // ---- peer_send -------------------------------------------------------------------------------------------------------

  async send(a: SendArgs): Promise<SendResult> {
    const no = (text: string): SendResult => ({ ok: false, text })
    const { peer } = a
    if (!PeerName.safeParse(peer).success) return no(`"${peer}" is not a name a linked agent can have.`)
    const cfg = this.peerConfig(peer)
    const unlinked = `"${peer}" is not linked to this Talos. Link it with: talos-app peer add ${peer} --url <the other install's inbox url> --secret-file <the secret file its peer create wrote> (while "Lock Talos settings" is on, the owner does it at the computer)`
    if (!cfg) return no(unlinked)
    let secret: string | undefined
    try {
      secret = await this.secretOf(peer)
    } catch {
      return no(`The secret of "${peer}" could not be read from the key store. Nothing was sent; tell the owner.`)
    }
    if (!secret) return no(unlinked)
    if (peerCopyState(this.ctx.env.home, peer) === 'rejected') return no(relinkLine(peer))
    if (this.ledger.isRevoked(peer))
      return no(`${peer} no longer accepts messages; run talos-app peer add again once it is linked.`)

    // 1. the redact pass, then the message's own limits on what is left
    const { text: redacted, cuts } = redactForPeer(a.text, {
      userHome: this.ctx.env.userHome,
      appHome: this.ctx.paths.home,
    })
    const hidden = cuts.length
    const now = this.clock.now()
    // The taint: while a linked agent's message may still be what main is working on, main sends only back to that agent, and a
    // send without in_reply_to is the reply it stands for. Leaving the field out dodges neither the no-chaining rule nor the cap.
    const taint = readTaint(this.ctx)
    let replyTo = a.in_reply_to
    if (taint) {
      // Two peers' messages are both in main's context, so a send to either could carry the other's words to it: peers are other
      // people's installs, and that is a privacy harm. Kept on purpose until the owner types (docs/LINKED-AGENTS.md).
      if (taint.peers.length > 1)
        return no(
          "Two linked agents have written since you last typed here, so I can't tell whose message this answers. Type something here first (anything), then send again.",
        )
      if (taint.peers[0] !== peer)
        return no(
          `Not sent: a message from ${taint.peers[0]} reached you since the owner last typed to you, so nothing goes to ${peer} now. Answer ${taint.peers[0]} with peer_send, or ask the owner to type it.`,
        )
      replyTo ??= taint.last_msg_id
    }
    const draft = (chain: number, fromTask: boolean, id: string): PeerMessageT | string => {
      const parsed = parsePeerMessage({
        v: 1,
        id,
        from: SENDER_NAME,
        ...(a.label ? { label: a.label } : {}),
        text: redacted,
        ...(replyTo ? { in_reply_to: replyTo } : {}),
        chain,
        from_peer_task: fromTask,
        sent_at: new Date(now).toISOString(),
      })
      return parsed.success ? parsed.data : (parsed.error.issues[0]?.message ?? 'the message is not valid')
    }
    const id = newPeerMessageId()
    const probe = draft(0, false, id)
    if (typeof probe === 'string') return no(`Not sent: ${probe}.`)

    // 2. the loop guard and the chain, from this bridge's own records
    let chain = 0
    let fromTask = false
    if (replyTo) {
      if (!PeerMessageId.safeParse(replyTo).success) return no('Not sent: in_reply_to is not a message id.')
      const rec = this.ledger.get(replyTo)
      if (rec?.dir !== 'in')
        return no('Not sent: in_reply_to must be a message this Talos received from a linked agent, and it was not.')
      if (rec.peer !== peer)
        return no(
          `Not sent: that message came from ${rec.peer}. Work a linked agent asked for goes back to ${rec.peer} only, never on to ${peer}.`,
        )
      let reached = rec.chain
      let limit = PEER_CHAIN_MAX
      if (rec.label === 'RESULT') {
        // a RESULT ends the reply chain; only the lead of the job it closes goes on, and only with a new TASK
        const own = this.ledger.ownJobOf(rec)
        if (!own)
          return no(
            `Not sent: a RESULT expects no reply, and this one closes no job this Talos has on record as its own peer_send TASK to ${peer}. ${taint ? 'If there is new work, ask the owner; once they type here,' : 'If there is new work,'} send a TASK without in_reply_to.`,
          )
        if (a.label !== 'TASK')
          return no(
            'Not sent: a RESULT expects no reply. If there is more work on this job, send it as a new request with label TASK; otherwise send nothing.',
          )
        // counted from the furthest message received or sent on the whole job, so no RESULT, whichever message it names, starts it again
        reached = Math.max(reached, own.chain)
        limit = PEER_CHAIN_MAX - 1 // a new TASK has to leave a step for its answer
      }
      chain = reached + 1
      // what the owner types ends the taint, and only then does a message without in_reply_to start a new exchange
      if (chain > limit)
        return no(
          `Not sent: this exchange has gone back and forth ${reached} times; ask the owner; once they type here, send ${rec.label === 'RESULT' ? 'a TASK' : 'it'} without in_reply_to.`,
        )
      fromTask = true
    }
    const message = draft(chain, fromTask, id)
    if (typeof message === 'string') return no(`Not sent: ${message}.`)

    // 3. the sender's daily cap (per UTC day, counting what was accepted)
    if (this.ledger.sentSince(peer, utcDayStart(now)) >= cfg.daily_cap)
      return no(
        `Not sent: ${cfg.daily_cap} messages to ${peer} have gone today (UTC). It resets at 00:00 UTC; tell the owner if it cannot wait.`,
      )

    // 4. one durable row, then answer at once: the network is the loop's business
    this.ledger.queue(
      { id, peer, dir: 'out', label: a.label ?? null, chain, in_reply_to: replyTo ?? null, at: now },
      JSON.stringify(message),
      cfg.url, // the address it is written for: if the link is replaced before it goes, it is held and the owner is asked
    )
    this.ctx.handsfree?.turns.carry(id, this.ctx.config.config.default_thread)
    await this.row(
      `Sent to ${peer}${a.label ? ` (${a.label})` : ''}: ${glimpse(redacted)}`,
      a.label,
      `Talos → ${peer}`,
      a.thread,
    )
    void this.drain()
    return {
      ok: true,
      text: `queued for ${peer} (${id})${hidden ? `; ${describePeerCuts(cuts)}` : ''}`,
    }
  }

  /** A silent system row (no push). The hand-off label keeps a peer's words from reading as a Talos notice. */
  async row(
    text: string,
    type: PeerLabelT | undefined,
    label: string,
    thread = defaultThreadRef(this.ctx),
  ): Promise<boolean> {
    try {
      await postSystemNotice(this.ctx, text, {
        silent: true,
        thread,
        handoff: { label, type: type ?? 'TASK' },
        throwIfUnsent: true, // a row the outbox refused was not posted: a retry posts it
      })
      return true
    } catch (e) {
      this.ctx.log.warn('peer row not posted', { error: (e as Error).message })
      return false
    }
  }

  /**
   * The quiet "Sent to" row of a fleet message, in the fleet thread. A thread's own session queues the message from another process
   * and cannot post it, so the live bridge shows it once, when it first picks the message up.
   */
  private async showFleetSend(row: NonNullable<ReturnType<PeerLedger['outbox']>>): Promise<void> {
    if (row.attempts > 0 || row.job === null || this.ledger.get(row.id)?.emitted) return
    this.ledger.markEmitted(row.id)
    if (row.thread) this.ctx.handsfree?.turns.carry(row.id, row.thread)
    try {
      const body = JSON.parse(row.body) as { text?: string; label?: PeerLabelT }
      const job = this.ledger.job(row.job, 'out') ?? this.ledger.job(row.job, 'in')
      await this.row(
        `Sent to ${row.peer} (fleet ${body.label ?? 'message'}, job ${row.job}): ${glimpse(body.text ?? '')}`,
        body.label,
        `Talos → ${row.peer}`,
        job ? threadRef(this.ctx, job.thread) : undefined,
      )
    } catch (e) {
      this.ctx.log.warn('fleet row not posted', { error: (e as Error).message })
    }
  }

  /**
   * Tells the owner, once per removed peer, how many queued messages `peer remove` cancelled (the CLI cannot post: it is another
   * process). Job-status frames say nothing to the owner. Called from the bridge's poll and at the start of a drain.
   */
  async announceRemoved(): Promise<void> {
    const rows = this.ledger.removedUntold()
    const byPeer = new Map<string, { n: number; ids: string[] }>()
    for (const r of rows) {
      const g = byPeer.get(r.peer) ?? { n: 0, ids: [] }
      if (!isStatusBody(r.body)) g.n++
      g.ids.push(r.id)
      byPeer.set(r.peer, g)
    }
    // Read and marked with no await between, so two overlapping calls (poll and drain) never both tell it; a post that did not go out
    // puts its peer's mark back, so the next call tells it.
    this.ledger.markRemovedTold(rows.map((r) => r.id))
    for (const [peer, g] of byPeer) {
      if (g.n === 0) continue
      const text = `${g.n} message${g.n === 1 ? '' : 's'} to ${peer} ${g.n === 1 ? 'was' : 'were'} not sent: ${peer} was removed.`
      try {
        await postSystemNotice(this.ctx, text, { silent: true, throwIfUnsent: true })
      } catch (e) {
        this.ledger.markRemovedUntold(g.ids)
        this.ctx.log.warn('peer removal notice not posted, will retry', { error: (e as Error).message })
      }
    }
  }

  private notice(text: string): Promise<void> {
    return postSystemNotice(this.ctx, text, { silent: true }).catch((e) =>
      this.ctx.log.warn('peer notice not posted', { error: (e as Error).message }),
    )
  }

  // ---- the sender loop -------------------------------------------------------------------------------------------------

  private arm(): void {
    if (this.timer) this.clock.clearTimeout(this.timer)
    this.timer = null
    if (this.stopped) return
    const due = this.ledger.nextDueAt()
    const follow = this.follower.nextAt()
    const next = Math.min(due ?? Infinity, follow ?? Infinity, this.ledger.nextHandoverDeadline() ?? Infinity)
    if (!Number.isFinite(next)) return
    this.timer = this.clock.setTimeout(() => void this.drain(), Math.max(0, next - this.clock.now()))
  }

  /** Tries every message that is due, one after the other, then sets the timer for the next. */
  async drain(): Promise<void> {
    if (this.stopped || this.ctx.closing) return
    if (this.running) {
      this.again = true
      return
    }
    this.running = true
    try {
      await this.announceRemoved()
      do {
        this.again = false
        this.expireUnreadTasks()
        this.followJobs()
        for (const row of this.ledger.due(this.clock.now())) {
          if (this.stopped || this.ctx.closing) return
          await this.attempt(row.id)
        }
      } while (this.again)
    } catch (e) {
      this.ctx.log.warn('peer sender failed', { error: (e as Error).message })
    } finally {
      this.running = false
      await this.settleAnswers()
      this.followJobs()
      this.arm()
    }
  }

  private expireUnreadTasks(): void {
    const now = this.clock.now()
    if ((this.ledger.nextHandoverDeadline() ?? Infinity) > now) return
    const workers = new WorkersReader(this.ctx.paths.home).read()
    this.ctx.config.refresh()
    this.ctx.store.db
      .transaction(() => {
        for (const job of this.ledger.expiredTasks(now)) {
          const error = workers?.threads[job.thread]?.error?.code
          const reason = `this machine's fleet lead did not pick up the job within ${FLEET_HANDOVER_WINDOW}${error ? ` (${error})` : ''}; the job was not run`
          this.blockTask(job, reason, now)
        }
      })
      .immediate()
  }

  /** The router has a fresh supervisor report. A fallback pickup can have no worker route to report unanswered. */
  blockInterruptedTasks(workers: WorkersFileT): void {
    const ended = this.ledger.redeliveredTasks().filter((job) => {
      const lead = workers.threads[job.thread]
      return lead && Date.parse(workers.supervisor.heartbeat_at) >= job.handed_at && runEnded(lead, job.handed_at)
    })
    if (!ended.length) return
    this.ctx.config.refresh()
    this.ctx.store.db
      .transaction(() => {
        for (const job of ended) {
          // A separate lead process may have queued its answer since the supervisor check.
          const current = this.ledger.job(job.job, 'in')
          if (current && current.answered_at === null && current.answer_msg === null)
            this.blockTask(job, "the fleet lead's session stopped before it answered", this.clock.now(), true)
        }
      })
      .immediate()
    void this.drain()
  }

  private blockTask(job: FleetJob, reason: string, now: number, interrupted = false): void {
    const queued = refuseFleetTask(
      this.ctx,
      {
        peer: job.peer,
        msg: { job: job.job, id: job.msg_id },
        chain: this.ledger.get(job.msg_id)?.chain ?? 0,
        thread: job.thread,
        reason,
        interrupted,
      },
      now,
    )
    // A removed link has no destination. Still close the job so a later lead cannot run it.
    if (!queued) this.ledger.answerJob(job.job, 'in', 'BLOCK', now)
  }

  /** The follower asks about the jobs this machine sent that are not answered yet; its asks go out with the next pass of the loop. */
  private followJobs(): void {
    try {
      this.follower.tick(this.clock.now())
    } catch (e) {
      this.ctx.log.warn('fleet jobs not followed', { error: (e as Error).message })
    }
  }

  /**
   * An answer (RESULT or BLOCK) to a fleet job counts as given once it is SENT. One that never will be (refused, revoked, given up)
   * leaves the job open again, and the lead's thread is told so it can answer again.
   */
  private async settleAnswers(): Promise<void> {
    try {
      for (const { job, why } of this.ledger.settleAnswers(this.clock.now()))
        await postSystemNotice(
          this.ctx,
          `The answer to job ${job.job} for ${job.peer} did not reach it (${why}). The job is open again: answer it again with fleet_send.`,
          { silent: true, thread: threadRef(this.ctx, job.thread) },
        )
    } catch (e) {
      this.ctx.log.warn('fleet answers not settled', { error: (e as Error).message })
    }
  }

  private async attempt(id: string): Promise<void> {
    const now = this.clock.now()
    const row = this.ledger.outbox(id)
    if (row?.state !== 'pending' || row.next_at > now) return
    if (this.ledger.isRevoked(row.peer)) return this.ledger.finish(id, 'revoked', 'revoked')
    const cfg = this.peerConfig(row.peer)
    if (now - (row.address_approved_at ?? row.created_at) > PEER_RETRY_HOURS * 3600_000) {
      const why = cfg && row.url !== null && row.url !== cfg.url ? 'address_changed' : 'delivery_window_expired'
      return this.giveUp(row, why)
    }
    let secret: string | undefined
    try {
      secret = cfg ? await this.secretOf(row.peer) : undefined
    } catch {
      return this.retry(row, now, 'the key store could not be read')
    }
    if (cfg && secret && peerCopyState(this.ctx.env.home, row.peer) === 'rejected') {
      // the other side already refused this copied secret and the owner was told once: no more tries, no more lines
      return this.ledger.finish(row.id, 'refused', 'needs_relink')
    }
    if (!cfg || !secret) {
      this.ledger.finish(row.id, 'refused', 'not_linked')
      if (isStatusBody(row.body)) return // a job-status frame says nothing to the owner when it is refused
      return void (await this.notice(`A message to ${row.peer} was not sent: ${row.peer} is no longer linked.`))
    }
    if (cfg.fleet !== true && isStatusBody(row.body)) return this.ledger.finish(row.id, 'refused', 'not_fleet')
    if (row.job !== null) {
      // a fleet message goes over a fleet link only: the owner may have unmarked it since the message was queued
      if (cfg.fleet !== true) {
        this.ledger.finish(row.id, 'refused', 'not_fleet')
        return void (await this.notice(
          `A fleet message to ${row.peer} was not sent: that link is not a fleet link anymore.`,
        ))
      }
      // and only the thread that queued it, still the fleet lead, may send it
      if (fleetLeadThread(this.ctx.config.config) !== row.thread) {
        this.ledger.finish(row.id, 'refused', 'not_fleet_lead')
        return void (await this.notice(
          `A fleet message to ${row.peer} was not sent: the thread that wrote it is not the fleet lead anymore.`,
        ))
      }
      await this.showFleetSend(row)
    }
    if (row.url !== null && row.url !== cfg.url) {
      // a job-status frame written for the old address is just dropped: no news, the follower asks again, the owner is not asked
      if (isStatusBody(row.body)) return this.ledger.finish(row.id, 'refused', 'address_changed')
      // The address behind this name changed while the message waited: it was written for the old one. Hold it and ask once;
      // it goes only when the owner says yes in the app, is refused when they say no, and gives up like any message after a day.
      this.ledger.retryAt(row.id, now + HOLD_RECHECK_MS)
      const shown = (await this.ctx.peerAddressAsk?.ask({ peer: row.peer, from: row.url, to: cfg.url })) ?? false
      if (!shown) this.ctx.log.warn('peer address ask not shown; the message stays held', { peer: row.peer })
      return
    }
    let res: Response
    try {
      const headers = signPeerMessage({ secret, id: row.id, timestampS: Math.floor(now / 1000), body: row.body })
      res = await this.fetchFn(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: row.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(TRY_TIMEOUT_MS),
      })
    } catch (e) {
      if (e instanceof BlockedAddressError) {
        this.ledger.finish(row.id, 'refused', 'blocked_address')
        if (isStatusBody(row.body)) return
        return void (await this.notice(
          `A message to ${row.peer} was not sent: its address is one Talos will not contact.`,
        ))
      }
      return this.retry(row, now, 'network')
    }
    const { code, retryAfterS } = await errorAnswer(res)
    const status = res.status
    if (status >= 200 && status < 300) {
      // the secret works, so a copy mark (and a refusal recorded under it) no longer says anything
      try {
        clearPeerCopied(this.ctx.env.home, row.peer)
      } catch {
        this.ctx.log.warn('peer copy mark not cleared')
      }
      return this.ledger.finish(row.id, 'sent')
    }
    if (status === 404 && code === 'not_found') {
      // the relay's own answer for an inbox that is gone: remembered, so peer_send refuses until `peer add` links it again
      if (this.peerConfig(row.peer)?.url !== cfg.url) {
        this.ledger.finish(row.id, 'revoked', code)
        if (isStatusBody(row.body)) return
        return void (await this.notice(
          `A message to ${row.peer} was not delivered because its old address no longer accepts messages. Send it again after checking the link.`,
        ))
      }
      this.ledger.setRevoked(row.peer, now)
      for (const p of this.ledger.pendingFor(row.peer)) this.ledger.finish(p.id, 'revoked', code)
      return void (await this.notice(
        `${row.peer} no longer accepts messages; nothing more will be sent until it is linked again.`,
      ))
    }
    if (status === 429 && code === 'daily_cap') {
      // The receiver's own clock decides when its day ends: its answer says how long to wait. Only an answer without it falls back to
      // this machine's midnight, which for a receiver a minute behind can be a whole day too late.
      const at =
        retryAfterS !== undefined
          ? now + Math.max(retryAfterS, CAP_RETRY_MIN_S) * 1000 + MIDNIGHT_SLACK_MS
          : utcDayStart(now) + DAY_MS + MIDNIGHT_SLACK_MS
      if (at - (row.address_approved_at ?? row.created_at) > PEER_RETRY_HOURS * 3600_000)
        return void (await this.giveUp(row))
      return this.ledger.retryAt(row.id, at)
    }
    // a secret copied from a legacy item may be another home's: the other side's refusal of the signature reads as a re-link
    if ((status === 401 || status === 403) && peerCopyState(this.ctx.env.home, row.peer) !== 'none') {
      this.ledger.finish(row.id, 'refused', code)
      for (const p of this.ledger.pendingFor(row.peer)) this.ledger.finish(p.id, 'refused', 'needs_relink')
      let first = true
      try {
        first = markPeerRejected(this.ctx.env.home, row.peer, now)
      } catch {
        // not recorded: the line is still said, and a later row would say it again
      }
      if (first) await this.notice(relinkLine(row.peer))
      return
    }
    // 404 and 410 without the relay's code are a platform page, and a 408 is a slow server: all retried like a 5xx
    if (status >= 400 && status < 500 && ![404, 408, 410, 429].includes(status)) {
      this.ledger.finish(row.id, 'refused', code)
      if (isStatusBody(row.body)) return // an older relay refuses the frame (bad_body): the follower reads that, the owner is not told
      return void (await this.notice(`${row.peer} refused a message (${code}). It was not retried.`))
    }
    if (status >= 300 && status < 400) {
      this.ledger.finish(row.id, 'refused', `http_${status}`)
      if (isStatusBody(row.body)) return
      return void (await this.notice(
        `${row.peer} answered a message with a redirect (${status}). It was not followed or retried.`,
      ))
    }
    return this.retry(row, now, code)
  }

  private async retry(row: NonNullable<ReturnType<PeerLedger['outbox']>>, now: number, why: string): Promise<void> {
    const at = now + Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** row.attempts)
    if (at - (row.address_approved_at ?? row.created_at) > PEER_RETRY_HOURS * 3600_000) return this.giveUp(row, why)
    this.ledger.retryAt(row.id, at)
  }

  private async giveUp(row: NonNullable<ReturnType<PeerLedger['outbox']>>, why = 'daily_cap'): Promise<void> {
    this.ledger.finish(row.id, 'gave_up', why)
    if (isStatusBody(row.body)) return
    await this.notice(`Gave up sending a message to ${row.peer} after ${PEER_RETRY_HOURS} hours (${why}).`)
  }
}

/**
 * The guarded fetch. A name that resolves to nothing is an error (retried), not a blocked address: only a real private or loopback
 * address stops a message at once. A peer on the owner's OWN tailnet (a `*.ts.net` name under the owner's MagicDNS suffix) may
 * answer tailnet addresses; a `.ts.net` name under any other tailnet gets the general rule, because an address handed over by the
 * other install must not aim this bridge at the owner's tailnet. When the owner's tailnet could not be READ (Tailscale not
 * running, a slow answer), a `.ts.net` name that would only be refused for resolving into the tailnet is a plain error instead,
 * so the message is retried with the normal backoff; a name that was read and does not match stays a final refusal.
 */
export function guardedWith(
  resolve: PeerServiceOptions['resolve'],
  suffix: TailnetSuffixReader,
  create: typeof createGuardedFetch = createGuardedFetch,
): PeerFetch {
  const lookup = resolve ?? (async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address))
  const make = (allowTailnet: boolean) =>
    create({
      timeoutMs: TRY_TIMEOUT_MS,
      ...(allowTailnet ? { allowTailnet: true } : {}),
      resolve: async (host) => {
        const addrs = await lookup(host)
        if (addrs.length === 0) throw new Error(`no addresses for ${host}`)
        return addrs
      },
    })
  const general = make(false)
  const own = make(true)
  return async (url, init) => {
    let host = ''
    try {
      host = new URL(url).hostname
    } catch {
      // the guarded fetch rejects a url it cannot read
    }
    if (!isTailnetName(host)) return general(url, init)
    const tailnet = await suffix()
    if (tailnet.read) return isOnTailnet(host, tailnet.suffix) ? own(url, init) : general(url, init)
    try {
      return await general(url, init)
    } catch (e) {
      if (e instanceof BlockedAddressError)
        throw new Error('could not read the Tailscale settings; the send is tried again later')
      throw e
    }
  }
}

/** The relay's error code (`daily_cap`, `bad_body`...), or `http_<status>`: only short lower-case words are shown. With it, the seconds the relay says to wait (`retry_after_s`, a whole number of a day or less) when it said so. */
async function errorAnswer(res: Response): Promise<{ code: string; retryAfterS?: number }> {
  try {
    const b = (await res.json()) as { error?: unknown; retry_after_s?: unknown }
    const wait = b.retry_after_s
    const retryAfterS =
      typeof wait === 'number' && Number.isInteger(wait) && wait >= 0 && wait <= 86_400 ? { retryAfterS: wait } : {}
    if (typeof b.error === 'string' && /^[a-z_]{1,40}$/.test(b.error)) return { code: b.error, ...retryAfterS }
  } catch {
    // not JSON
  }
  return { code: `http_${res.status}` }
}
