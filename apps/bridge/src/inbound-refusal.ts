// What a replayed frame that this Mac already refused is told again (inbound.ts): kept apart so inbound.ts stays within its size budget.
import { ErrorCode } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { errorFrame } from './frames-out.ts'
import { GAVE_UP, GAVE_UP_AGAIN } from './inbound-give-up.ts'
import { CLOCK_OFF_MESSAGE } from './inbound-shared.ts'
import { PAIR_FIRST } from './inbound-waiting.ts'
import { say } from './owner-words.ts'

/**
 * A replayed card tap, notification tap or message this Mac already refused. A send only says the frame was handed to
 * the socket: the first refusal, and the `consumed` after it, may have died with that socket (the relay replaying the
 * frame is the sign), while the relay told the phone "done" or the app shows "sent". So the stored outcome is sent
 * again; the relay turns it into the failed-tap push, or into the message's failed row, once however often it hears it.
 * Returns false when the refusal could not be sent now; the caller then does not ack and the relay replays once more.
 * `held`: the outcome noted in memory for this id (a message that was given up, inbound-give-up.ts, whose store write may have failed).
 */
export function resendRefusal(ctx: BridgeContext, id: string, type: string, held?: string): boolean {
  const outcome = held ?? ctx.store.seenOutcome(id)
  if (!outcome?.startsWith('rejected:')) return true
  const parsed = ErrorCode.safeParse(outcome.slice('rejected:'.length))
  const code = parsed.success ? parsed.data : 'internal'
  // only the code was kept, so the words are rebuilt from it
  const words =
    (type === 'native.act' && outcome !== GAVE_UP) || type === 'card.resolve'
      ? 'That tap did not go through. Open Talos to check.' // the code does not say whose clock was off, or that none was
      : outcome === GAVE_UP
        ? GAVE_UP_AGAIN
        : code === 'stale'
          ? CLOCK_OFF_MESSAGE
          : code === 'device_not_pinned'
            ? PAIR_FIRST()
            : say({
                mac: 'Your Mac refused it when it first arrived.',
                linux: 'Your computer refused it when it first arrived.',
              })
  return ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), code, words, id))
}
