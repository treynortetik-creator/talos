// An owner message whose hand-over failed too often (inbound-reask.ts `spent`). It is refused like any message this Mac cannot take: the
// relay marks the row as not having reached the agent, with Edit to send it again, and puts these words in its thread. The words
// quote the message, so the owner knows which one it was. From then on it is settled: the owner was told it did not arrive, so it must
// not arrive later beside the copy they send again.
import { clipUnits } from '@talos-app/protocol'
import { errorFrame } from './frames-out.ts'
import type { Inbound } from './inbound.ts'
import type { Item, Of } from './inbound-shared.ts'

/** The seen outcome of a given-up message. No wire error code: `resendRefusal` reads it as `internal` and uses GAVE_UP_AGAIN. */
export const GAVE_UP = 'rejected:gave_up'
/** For a refusal that has to be sent again: only the outcome was kept, not the message. */
export const GAVE_UP_AGAIN =
  'Talos could not pass it to your agent and has stopped trying. If it still matters, send it again from its thread.'

/** The message on one line, short enough for a notice; its files when it has no words. */
function named(m: Of<'message'> | undefined): string {
  if (!m) return 'your message' // it never got past its owner check, so its words are not known to be the owner's
  const line = (m.text ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim()
  if (line) {
    const cut = clipUnits(line, 80)
    return `"${cut}${cut.length < line.length ? '\u2026' : ''}"`
  }
  if (!m.attachments.length) return 'your message' // only shared material or a note: not the owner's own words, so not quoted
  return m.attachments.length > 1 ? `your message with ${m.attachments.length} files` : 'your message with a file'
}

/** A store that cannot be read has no answer. That may be the very failure, so it does not keep the message from being given up. */
function seen(inbound: Inbound, id: string): boolean {
  try {
    return inbound.isSeen(id)
  } catch {
    return false
  }
}

/** Called after a failed hand-over was counted: tells the owner and settles the message once its tries are used up. */
export function giveUp(inbound: Inbound, it: Item): void {
  const { ctx } = inbound
  const tries = inbound.reAsk.spent(it)
  if (tries === undefined || ctx.closing) return
  const id = it.frame.id
  try {
    const f = it.message ?? (it.frame as Of<'message'>)
    const ids = [id, f.client_msg_id]
    // handed over, and only the books after it failed: the agent has it
    if (ids.some((x) => seen(inbound, x))) return
    const how =
      it.frame.type === 'message' ? 'tap Edit under that message, then send it' : 'open its thread and send it again'
    const words = `Talos tried ${tries} times to pass ${named(it.message)} to your agent and could not. It has stopped trying. To send it again, ${how}.`
    // not sent (the link is down): nothing is settled, the message stays queued and this is decided again after the next try
    if (!ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), 'internal', words, id))) return
    ctx.log.warn('owner message given up', { id, tries })
    // noted in memory first: the store that failed the hand-over may refuse this write too (isSeen tries it, and again later)
    inbound.noteHandedOver(ids, GAVE_UP)
    inbound.reAsk.settle(id)
    seen(inbound, id)
    inbound.ack(id, 'consumed')
  } catch (e) {
    ctx.log.error('giving up a message failed', { id, error: (e as Error).message })
  }
}
