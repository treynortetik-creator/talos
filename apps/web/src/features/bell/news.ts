// The bell's second list: threads with something new, newest first. A thread that already stands under "Needs you" is not
// repeated. The Inbox has no row anywhere, so what was written there (start/inboxNotes.ts) is listed here too.
import { isSpokenFollowUp, type MessageT, ownValue } from '@talos-app/protocol'
import type { ClientState } from '../../lib/client.ts'
import { inboxNotes } from '../start/inboxNotes.ts'
import { lastLine } from '../threads/lastLine.ts'
import { listedUnread } from '../threads/MarkAllRead.tsx'
import { newestMessage } from '../threads/newestMessage.ts'
import type { BellLine } from './lines.ts'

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

export function buildNews(s: Input, lines: readonly BellLine[], inboxOpenedAt = 0): NewsLine[] {
  const waits = new Set(lines.filter((l) => l.kind === 'thread' || l.kind === 'main').map((l) => l.threadId))
  const ids = listedUnread(s).filter((id) => !waits.has(id))
  if (inboxNotes(s, inboxOpenedAt) > 0) ids.push('inbox')
  return ids
    .map((id) => {
      const said = (ownValue(s.messages, id) ?? []).filter(
        (m) => m.author !== 'owner' && m.kind !== 'card' && !isSpokenFollowUp(m),
      )
      const m = newestMessage(said)
      const n = ownValue(s.unread, id) ?? 0
      return {
        threadId: id,
        name: s.threads.find((t) => t.id === id)?.name ?? id,
        text: (m && newsText(m)) || `${n} new`,
        at: m?.created_at ?? '',
      }
    })
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
}
