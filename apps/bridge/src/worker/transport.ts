// How a worker-mode bridge sends (docs/OPTION-C.md). Every frame goes to main's live bridge over hub.sock, and the hub checks,
// sends and acks it. Hub down while Main restarts: the send waits for it and goes again (hub-hold.ts). Hub down otherwise: nothing is sent. A thread session used to fall back to signing for the relay itself over HTTP; it
// no longer does (R0754), so an agent's session never needs the bridge key to speak. It says so in plain words instead. Its files and
// pages go through the hub too (worker/hub-files.ts), so a thread session loads no key at all.
import type { Frame } from '@talos-app/protocol'
import { HeldSeen } from '../held-seen.ts'
import type { HubClient } from '../hub/client.ts'
import type { Logger } from '../log.ts'
import {
  AnswerLostError,
  type DurableResult,
  MainNotAnsweringError,
  RelayRejectedError,
  type Transport,
} from '../transport.ts'
import { HOLD_MAX_SENDS } from './hub-hold.ts'
import type { WorkerStore } from './store.ts'

/**
 * How long a status waits for the hub's word on it. An older hub gives none for a frame it took, so the first status of a
 * connection that gets no answer in this time teaches the transport to stop waiting, until the hub welcomes it again (a restarted
 * hub may be a newer one). A welcome carrying a feature word was weighed and left: the welcome line is a strict schema, so a new
 * hub adding a field would make every older worker drop its welcome.
 */
export const STATUS_ACK_WAIT_MS = 2_000

/** The hub answered a status frame with a refusal other than "not sent". */
export class HubRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export class WorkerTransport implements Transport {
  constructor(
    private readonly threadId: string,
    private readonly hub: HubClient,
    private readonly store: WorkerStore,
    private readonly log: Logger,
    private readonly now: () => number,
    private readonly statusAckWaitMs = STATUS_ACK_WAIT_MS,
  ) {
    // Main was restarting when the agent read: the hub hears of it on the next welcome (and keeps it itself while the relay is away)
    this.seen = new HeldSeen((f) => hub.fire(f))
    hub.onWelcome = () => this.seen.flush()
  }

  private readonly seen: HeldSeen

  /** The connection (by welcome count) on which the hub gave no word on a status: no more waiting for one there. */
  private deafHubOn = -1

  /** `set_status` and receipts need the hub; a reply or a card needs it too now. */
  get live(): boolean {
    return this.hub.connected
  }

  async sendDurable(frame: Frame): Promise<DurableResult> {
    // the worker's own `card` tool just minted this id; the hub refuses a card.create with no raiser row of this thread
    if (frame.type === 'card.create') this.store.setCardRaiser(frame.card.id, this.threadId, this.now())
    // The hub link drops while Main restarts. The send waits for it in line (HubClient.turn) and goes with the SAME frame, so its
    // id is the key that makes it once. A frame the hub may already have (its link closed in flight, or it did not answer) is
    // never sent again: that is the "may or may not have gone" answer, not a guess.
    for (let sends = 0; sends < HOLD_MAX_SENDS; sends++) {
      if (!this.hub.connected) await this.hub.ensureConnected() // a hello waiting out its backoff is made now
      const a = await this.hub.turn(() => this.hub.out(frame))
      if (a.state === 'sent' || a.state === 'queued') {
        // only a card the hub took counts as the worker's answer (WorkerStore.answeredIn); the row written above is the ownership record
        if (frame.type === 'card.create') this.store.confirmCardRaiser(frame.card.id, this.now())
        return { state: a.state === 'sent' ? 'acked' : 'queued' }
      }
      if (a.code !== 'hub_down' && a.code !== 'hub_closed' && a.code !== 'timeout')
        throw new RelayRejectedError(a.code ?? 'refused', a.message ?? 'the hub refused it')
      this.log.warn('hub did not take a frame', { type: frame.type, code: a.code })
      // the hub had the frame, or may have: its answer was lost, not its refusal. Saying "not sent" here would be a guess.
      if (a.code !== 'hub_down') throw new AnswerLostError()
      // hub_down: the link went between the wait and the write, so nothing was written. Wait again.
    }
    throw new MainNotAnsweringError('down', 0)
  }

  sendEphemeral(frame: Frame): boolean {
    return this.seen.offer(frame)
  }

  async sendEphemeralChecked(frame: Frame): Promise<boolean> {
    if (!this.hub.connected) return false
    const link = this.hub.welcomeCount
    if (this.deafHubOn === link) return this.hub.fire(frame) // this hub answers no status: as before, fire and forget
    const a = await this.hub.out(frame, this.statusAckWaitMs)
    // no answer while the same connection stayed up: the hub is an older one
    if (a.code === 'timeout' && this.hub.connected && this.hub.welcomeCount === link) this.deafHubOn = link
    // only the hub's own "not sent" counts: a lost or missing answer (an older hub gives none for a frame it took) is not a refusal
    if (a.state === 'refused' && a.code === 'not_sent') return false
    // any other word from the hub is a refusal of the frame itself (e.g. the thread is no longer its own session): say so
    if (a.state === 'refused' && a.code && a.code !== 'timeout' && a.code !== 'hub_down' && a.code !== 'hub_closed')
      throw new HubRefusedError(a.code, a.message ?? 'the hub refused it')
    return true
  }
}
