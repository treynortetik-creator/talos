// How a worker-mode bridge sends (docs/OPTION-C.md). Every frame goes to main's live bridge over hub.sock, and the hub checks,
// sends and acks it. Hub down: nothing is sent. A thread session used to fall back to signing for the relay itself over HTTP; it
// no longer does (R0754), so an agent's session never needs the bridge key to speak. It says so in plain words instead. Its files and
// pages go through the hub too (worker/hub-files.ts), so a thread session loads no key at all.
import type { Frame } from '@talos-app/protocol'
import type { HubClient } from '../hub/client.ts'
import type { Logger } from '../log.ts'
import {
  AnswerLostError,
  BridgeNotRunningError,
  type DurableResult,
  RelayRejectedError,
  type Transport,
} from '../transport.ts'
import type { WorkerStore } from './store.ts'

export class WorkerTransport implements Transport {
  constructor(
    private readonly threadId: string,
    private readonly hub: HubClient,
    private readonly store: WorkerStore,
    private readonly log: Logger,
    private readonly now: () => number,
  ) {}

  /** `set_status` and receipts need the hub; a reply or a card needs it too now. */
  get live(): boolean {
    return this.hub.connected
  }

  async sendDurable(frame: Frame): Promise<DurableResult> {
    // the worker's own `card` tool just minted this id; the hub refuses a card.create with no raiser row of this thread
    if (frame.type === 'card.create') this.store.setCardRaiser(frame.card.id, this.threadId, this.now())
    if (this.hub.connected) {
      const a = await this.hub.out(frame)
      if (a.state === 'sent') return { state: 'acked' }
      if (a.state === 'queued') return { state: 'queued' }
      if (a.code !== 'hub_down' && a.code !== 'hub_closed' && a.code !== 'timeout')
        throw new RelayRejectedError(a.code ?? 'refused', a.message ?? 'the hub refused it')
      this.log.warn('hub did not take a frame', { type: frame.type, code: a.code })
      // the hub had it, or may have: its answer was lost, not its refusal. Saying "not sent" here would be a guess that can be wrong.
      if (a.code !== 'hub_down') throw new AnswerLostError()
    }
    throw new BridgeNotRunningError()
  }

  sendEphemeral(frame: Frame): boolean {
    return this.hub.fire(frame)
  }
}
