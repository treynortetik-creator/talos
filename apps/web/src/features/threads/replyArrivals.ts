// Which messages are news for the chat on screen, each once, by its id. The shell starts this before the chat's own code is there:
// what comes meanwhile waits for the chat. Of the replies missed while away only the newest is told, once all of them are in.
import { isSpokenFollowUp, type MessageT, ownValue } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'

export type Arrival = { message: MessageT; from?: 'Shared' | 'New event'; missed?: boolean }
type Chat = { threadId: string; hear: (a: Arrival) => void }

const isAnswer = (m: MessageT) => m.author === 'agent' && !isSpokenFollowUp(m)

function follow(client: TalosClient) {
  let viewing: string | null = null
  let chat: Chat | null = null
  let waiting: Arrival[] = []
  let missed: MessageT | undefined
  const told: string[] = []
  const here = () => chat?.threadId ?? viewing

  const arrive = (a: Arrival) => {
    const { id, thread_id } = a.message
    if (document.hidden || thread_id !== here() || told.includes(id)) return
    told.push(id)
    if (told.length > 50) told.shift()
    if (chat) chat.hear(a)
    else waiting.push(a)
  }
  const tellMissed = () => {
    if (missed) arrive({ message: missed, missed: true })
    missed = undefined
  }

  client.onFrame('reply', ({ message, silent }, meta) => {
    if (silent || !isAnswer(message)) return
    if (!meta?.catchup) arrive({ message })
    // one told already is newer than those before it
    else if (message.thread_id === here()) missed = told.includes(message.id) ? undefined : message
  })
  client.onFrame('message.stored', ({ message }, meta) => {
    if (meta?.catchup) return
    if (message.via === 'share') arrive({ message, from: 'Shared' })
    else if (message.author === 'hook') arrive({ message, from: 'New event' })
  })
  client.onFrame('catchup.batch', ({ more }) => {
    if (!more) tellMissed()
  })
  client.onFrame('catchup.snapshot', ({ messages }) => {
    const { unread, readUpto, catchup } = client.store.getState()
    const thread = here()
    // it carries the newest rows, read or not: only what this device had not seen, and no other device read, is news
    if (!thread || !ownValue(unread, thread)) return
    const seen = Math.max(catchup?.since_seq ?? 0, ownValue(readUpto, thread) ?? 0)
    missed = messages
      .filter((m) => m.thread_id === thread && isAnswer(m) && (m.seq ?? 0) > seen)
      .reduce<MessageT | undefined>((a, m) => (a && (a.seq ?? 0) > (m.seq ?? 0) ? a : m), undefined)
    tellMissed()
  })

  return {
    /** The chat on screen, whether or not it is drawn yet. */
    view(threadId: string | null) {
      viewing = threadId
      waiting = waiting.filter((a) => a.message.thread_id === threadId)
    },
    /** The chat stands: it hears what waited, and what comes. Returns the end. */
    listen(threadId: string, hear: Chat['hear']) {
      const mine = { threadId, hear }
      chat = mine
      const late = waiting
      waiting = []
      for (const a of late) if (a.message.thread_id === threadId) hear(a)
      return () => {
        if (chat === mine) chat = null
      }
    },
  }
}

const followed = new WeakMap<TalosClient, ReturnType<typeof follow>>()

export function replyArrivals(client: TalosClient): ReturnType<typeof follow> {
  let arrivals = followed.get(client)
  if (!arrivals) {
    arrivals = follow(client)
    followed.set(client, arrivals)
  }
  return arrivals
}
