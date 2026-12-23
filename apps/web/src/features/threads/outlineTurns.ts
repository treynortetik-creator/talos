// Ported from t3code apps/web/src/components/chat/timelineMinimapItems.ts, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import type { MessageT } from '@talos-app/protocol'

import { parseMarkdown } from '../../lib/markdown.ts'

export type Turn = { id: string; prompt: string; answer: string; at: string }

// Messages are replaced when they stream or change. Reuse previews for the unchanged history.
const previews = new WeakMap<MessageT, string>()
function snippet(message: MessageT) {
  const cached = previews.get(message)
  if (cached !== undefined) return cached
  const raw = (message.text || message.transcript?.text || message.attachments?.[0]?.name || '').slice(0, 1500)
  const text =
    message.format === 'markdown'
      ? parseMarkdown(raw)
          .map(
            (block) =>
              block.children
                ?.map((token) => (token.type === 'softbreak' || token.type === 'hardbreak' ? ' ' : token.content))
                .join('') ?? block.content,
          )
          .join(' ')
      : raw
  const preview = text.replace(/\s+/g, ' ').trim()
  previews.set(message, preview)
  return preview
}

export function outlineTurns(rows: readonly { message?: MessageT }[]): Turn[] {
  const turns: Turn[] = []
  for (const { message } of rows) {
    if (!message || message.via === 'share' || !['text', 'file', 'voice_turn', 'voice_note'].includes(message.kind))
      continue
    if (message.author === 'owner') {
      turns.push({ id: message.id, prompt: snippet(message) || 'User message', answer: '', at: message.created_at })
    } else if (message.author === 'agent') {
      const turn = turns.at(-1)
      if (turn) turn.answer = snippet(message)
    }
  }
  return turns
}
