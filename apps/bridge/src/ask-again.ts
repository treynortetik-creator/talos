// "Ask again" and "Try again" on a card send a fixed sentence with no id in it (protocol ask-again.ts): the owner reads it in the chat.
// The agent still has to know which card is meant. The message's own id says it; from an app that does not do that, the Mac can only
// name the latest card that ran out or failed in that thread, and says that it is a guess. Neither allows anything: asking again only makes
// a new card, and only the owner's answer to that card counts.
import { ASK_AGAIN_CARD_TEXT, ASK_AGAIN_TEXT, askedAbout, TRY_AGAIN_TEXT } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'

type Asked = { thread_id: string; text: string; client_msg_id: string }
export function askAgainNotes(ctx: Pick<BridgeContext, 'ledger'>, m: Asked): string[] {
  const failed = m.text === TRY_AGAIN_TEXT
  if (!failed && m.text !== ASK_AGAIN_TEXT && m.text !== ASK_AGAIN_CARD_TEXT) return []
  const here = ctx.ledger.list().filter((r) => r.binding.thread_id === m.thread_id)
  const meant = here.find((r) => askedAbout(m.client_msg_id, r.id))
  if (meant) return [`(The owner tapped this on card ${meant.id}.)`]
  const last = here.filter((r) => r.state === (failed ? 'failed' : 'expired')).at(-1)
  return last
    ? [
        `(This is probably about card ${last.id}, the latest one that ${failed ? 'failed' : 'ran out'} in this thread. If it may be another, ask.)`,
      ]
    : []
}
