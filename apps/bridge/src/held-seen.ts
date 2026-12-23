// "Seen" receipts that found their link down. A receipt goes out once, when the agent reads the message, and nothing else ever
// says it again: dropped, the phone stays on "Delivered" for good. So each is kept here and goes when the link is back. In memory
// only. Sending one late or twice is safe: the relay never takes a message back from `seen`.
import type { Frame } from '@talos-app/protocol'

/** Only messages already on the Mac can be read while its link is down, so a real cut holds a few. Over this, the oldest goes. */
export const HELD_SEEN_MAX = 200

export class HeldSeen {
  /** By message id: a message read again during the same cut is told once. */
  private held = new Map<string, Frame>()

  /** `send` is the link's own: false means it did not take the frame. Any frame but a `seen` receipt is passed straight through. */
  constructor(private readonly send: (frame: Frame) => boolean) {}

  /** Sends the frame, and keeps a `seen` the link did not take. False still means "not sent now". */
  offer(frame: Frame): boolean {
    const sent = this.send(frame)
    if (frame.type !== 'receipt' || frame.state !== 'seen') return sent
    this.held.delete(frame.message_id)
    if (sent) return true
    this.held.set(frame.message_id, frame)
    if (this.held.size > HELD_SEEN_MAX) this.held.delete(this.held.keys().next().value as string)
    return false
  }

  /** The link is back: sends what was kept, oldest first. One it does not take stays, with the rest, for the next time. */
  flush(): void {
    for (const [id, frame] of this.held) {
      if (!this.send(frame)) return
      this.held.delete(id)
    }
  }
}
