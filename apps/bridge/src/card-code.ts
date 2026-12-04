// Where a `peer link` card's pairing code goes after the run (card-cli.ts): ONCE, as a `card.code` frame, to the app socket that sent the
// owner's signed `card.resolve` (`ref` is that frame's id; the relay finds the socket by it). It goes through `sendEphemeral`, never
// `sendDurable`: no outbox row, no history row, no seen id, no log line, no thread message. If the relay or the Mac's link to it
// cannot take it, nothing is queued: the run says so in words and the owner asks for a new card.
import { CARD_CODE_FEATURE } from '@talos-app/protocol'
import type { CodeSink } from './card-cli.ts'
import type { BridgeContext } from './context.ts'
import { cardCodeFrame } from './frames-out.ts'

/**
 * The sink for one approved card. `ready` needs a live relay link and a relay whose last `ready` listed card-code/1 (a relay without it
 * would refuse the frame, and an app that does not draw it would never show the code), so a `peer link` card on an older relay or app
 * runs nothing at all.
 */
export function cardCodeSink(
  ctx: Pick<BridgeContext, 'transport' | 'clock'>,
  relayFeatures: readonly string[],
  tap: { ref: string; card_id: string },
): CodeSink {
  return {
    ready: ctx.transport.live && relayFeatures.includes(CARD_CODE_FEATURE),
    give: (code) => ctx.transport.sendEphemeral(cardCodeFrame(ctx.clock.now(), { ...tap, code })),
  }
}
