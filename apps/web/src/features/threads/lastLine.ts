// One line of a thread's newest message, for a list row and the bell.
import type { MessageT } from '@talos-app/protocol'

/** Drops markdown markup only: link syntax, heading/quote/list-bar markers at a line start, emphasis and code ticks around words. */
function stripMarkdown(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?)+/gm, '')
    .replace(/`+/g, '')
    .replace(/(?<=\S)(?:\*{1,3}|~~)|(?:\*{1,3}|~~)(?=\S)/g, '')
    .replace(/(?<![\p{L}\p{N}])_{1,3}(?=\S)|(?<=\S)_{1,3}(?![\p{L}\p{N}_])/gu, '')
}

export function lastLine(m: MessageT | undefined): string {
  if (!m) return 'No messages yet'
  if (m.kind === 'voice_note') return 'Voice note'
  if (m.kind === 'card') return 'Card'
  if ((m.attachments ?? []).length > 0 && !m.text) return m.attachments?.[0]?.name ?? 'Attachment'
  if (m.kind === 'app' && !m.text) return m.app?.label ?? 'App view'
  // A heartbeat digest carries outside text: the preview says what it is first.
  // Only markdown-format text loses markup; plain text keeps every character (`MAX_RETRIES`, `#42`, `5 > 3`, `~/notes`).
  const text = m.format === 'markdown' ? stripMarkdown(m.text ?? '') : (m.text ?? '')
  return `${m.heartbeat ? 'Heartbeat: ' : ''}${text}`.replace(/\s+/g, ' ').trim().slice(0, 120)
}
