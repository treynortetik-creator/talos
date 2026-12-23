// What the owner reads when a message they wrote did not reach the agent and its thread was deleted meanwhile. The row and its
// "Not delivered" are then in a thread nobody can open, so a note in the default thread carries the words themselves. Written by
// the relay (for every device) and by the sender's own app: both must build the same rows.

/** What of a message is worth keeping. Read from a frame or a stored row, so every part is checked before use. */
type LostParts = { text?: unknown; attachments?: unknown; share_content?: unknown; refs?: unknown }

/** `Message.text` holds no more than this. */
const NOTE_MAX = 32_000

const words = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}

/** Everything the message held, as text: files are named, because a note cannot carry them. */
function lostWords(lost: LostParts): string {
  const files = (Array.isArray(lost.attachments) ? lost.attachments : []).map((a) => words(record(a).name) || 'a file')
  const notes = (Array.isArray(lost.refs) ? lost.refs : []).map((r) => words(record(r).path)).filter(Boolean)
  const shared = record(lost.share_content)
  const page = [shared.title, shared.url, shared.text].map(words).filter(Boolean)
  return [
    typeof lost.text === 'string' && lost.text.trim() ? lost.text : '',
    page.length > 0 ? `Shared with it:\n${page.join('\n')}` : '',
    notes.length > 0 ? `Memory notes sent with it: ${notes.join(', ')}` : '',
    files.length > 0 ? `Attached, to be added again: ${files.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * The texts of the rows to put in the default thread: `what` (one sentence on what happened), then the message. Nearly always
 * one; a message near the size limit runs on in a second row, so none of it is lost.
 */
export function goneThreadNotes(what: string, lost: LostParts): string[] {
  const kept = lostWords(lost)
  const lead = `${what}\nThe thread you wrote it in is no longer there.`
  let rest = kept ? `${lead} To send it, copy it into another thread:\n\n${kept}` : lead
  const out: string[] = []
  while (rest.length > NOTE_MAX) {
    // never between the two halves of one character (an emoji)
    const cut = /[\uD800-\uDBFF]/.test(rest[NOTE_MAX - 1] ?? '') ? NOTE_MAX - 1 : NOTE_MAX
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  return [...out, rest]
}
