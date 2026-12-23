// Messages from a phone this Mac has not paired yet (#2223). A new Mac connects before any phone can be paired with it, so what
// the owner wrote while the old one was dead arrives first. Such a message is left on the relay, unconsumed: nothing of it is
// kept here, shown or trusted. When a phone is paired the bridge says hello again, the relay sends everything unconsumed once
// more, and each message then passes the ordinary signature check or is refused.
import { claimsNativeReply, nativeReplyMessageId, WAITING_FEATURE } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { errorFrame, receiptFrame } from './frames-out.ts'
import type { Item } from './inbound-shared.ts'
import { say } from './owner-words.ts'

/** Phones told to pair again, at most this many in the window: a flood of made-up device ids must not fill the thread. */
const TOLD_LIMIT = 5
const TOLD_WINDOW_MS = 10 * 60_000

const PAIR_WAITING = () =>
  say({
    mac: 'Pair this phone with your new Mac. What you already sent is waiting and arrives once it is paired.',
    linux: 'Pair this phone with your new computer. What you already sent is waiting and arrives once it is paired.',
  })
/** The words of a final refusal: nothing waits. */
export const PAIR_FIRST = () =>
  say({
    mac: 'Pair this phone with your Mac, then try again.',
    linux: 'Pair this phone with your computer, then try again.',
  })

/**
 * The message id of a frame that carries only the owner's words: a message, or a Reply typed in a notification. Undefined for
 * everything else, so nothing that acts (an Approve, a card tap, a settings change, a Run) can happen late because of a pairing.
 * The frame is unverified here. Changing it to look like words breaks its signature, which is checked before it is accepted.
 */
function wordsId(it: Item): string | undefined {
  const f = it.frame
  if (f.type === 'message') return f.intent !== 'run' ? f.client_msg_id : undefined
  if (f.type === 'native.act') return claimsNativeReply(f) ? nativeReplyMessageId(f.id) : undefined
  return undefined
}

export class WaitingForPair {
  /** Something was left on the relay since the last hello. A flag and not a list, so a flood has nothing to fill. */
  private some = false
  private told: Array<{ id: string; at: number }> = []

  constructor(
    private readonly ctx: BridgeContext,
    /** Says hello to the relay again, which re-sends every unconsumed frame in order. */
    private readonly sayHello: (() => void) | undefined,
  ) {}

  /**
   * Whether a frame from a device this Mac does not know may wait: only the owner's words (wordsId), and only what the relay
   * took before this Mac's first pairing, or any while nobody was ever paired. Later ones are refused, as a stranger's always were. The relay's stamp is unsigned;
   * it only chooses between waiting and refusing, never whether a message is accepted.
   */
  mayWait(it: Item): boolean {
    if (!this.sayHello || wordsId(it) === undefined) return false
    const first = this.ctx.devices.firstPinnedAt()
    if (first === undefined) return true
    const at = Date.parse((it.raw.relay as { received_at?: string } | undefined)?.received_at ?? '')
    return Number.isFinite(at) && at < first
  }

  /** Leaves the message on the relay, marked as waiting for every device to see, and tells its phone once to pair again. */
  keep(it: Item, deviceId: string, relayFeatures: readonly string[]): void {
    this.some = true
    const now = this.ctx.clock.now()
    const msgId = wordsId(it)
    if (msgId && relayFeatures.includes(WAITING_FEATURE))
      this.ctx.transport.sendEphemeral(receiptFrame(now, msgId, 'waiting'))
    this.told = this.told.filter((x) => now - x.at < TOLD_WINDOW_MS)
    if (this.told.length >= TOLD_LIMIT || this.told.some((x) => x.id === deviceId)) return
    const told = errorFrame(now, 'device_not_pinned', PAIR_WAITING(), it.frame.id, undefined, true)
    if (this.ctx.transport.sendEphemeral(told)) this.told.push({ id: deviceId, at: now })
  }

  /** A hello's replay brings every waiting message again. */
  onReady(): void {
    this.some = false
  }

  /** A phone was paired or revoked: what waits is judged again. */
  decideAgain(): void {
    if (!this.some) return
    this.some = false
    this.sayHello?.()
  }
}
