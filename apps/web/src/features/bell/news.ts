// Only the Inbox can have unread notes without a row in the thread list.
import { isSpokenFollowUp, type MessageT } from '@talos-app/protocol'
import type { ClientState } from '../../lib/client.ts'
import { inboxNotes } from '../start/inboxNotes.ts'
import { lastLine } from '../threads/lastLine.ts'
import { newestMessage } from '../threads/newestMessage.ts'

export type NewsLine = { threadId: string; name: string; text: string; at: string }

const MAX = 90

/** The first sentence, at most 90 characters, never a block of code. */
export function newsText(m: MessageT): string {
  const line = lastLine({ ...m, ...(m.text ? { text: m.text.replace(/```[\s\S]*?(?:```|$)/g, ' ') } : {}) })
  const end = line.search(/[.!?](?= )/)
  const one = end > 0 && end < MAX ? line.slice(0, end + 1) : line
  if (one.length <= MAX) return one
  const cut = one.slice(0, MAX)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), MAX / 2)).trimEnd()}…`
}

type Input = Pick<ClientState, 'threads' | 'unread' | 'messages' | 'readUpto' | 'config'>

export function buildNews(s: Input, inboxOpenedAt = 0): NewsLine[] {
  const count = inboxNotes(s, inboxOpenedAt)
  if (!count) return []
  const m = newestMessage(
    s.messages.inbox?.filter((m) => m.author !== 'owner' && m.kind !== 'card' && !isSpokenFollowUp(m)),
  )
  return [
    {
      threadId: 'inbox',
      name: s.threads.find((t) => t.id === 'inbox')?.name ?? 'Inbox',
      text: (m && newsText(m)) || `${count} new`,
      at: m?.created_at ?? '',
    },
  ]
}
