// The audio of a reply comes after its text, as a message of its own (the bridge's tools/send.ts). The thread draws the two as one row.
import { isSpokenAudio, type MessageT } from '@talos-app/protocol'

/** The joined row of a text, kept while its two messages are the same objects: a memoized row must not redraw every time. */
const joined = new WeakMap<MessageT, { audio: MessageT; row: MessageT }>()

/** The messages with each spoken audio inside the text it reads. Audio whose text is not among them stays a row of its own. */
export function joinSpoken(messages: readonly MessageT[]): readonly MessageT[] {
  const audios = messages.filter(isSpokenAudio)
  if (audios.length === 0) return messages
  const texts = new Set<string>(messages.filter((m) => m.author === 'agent' && m.kind === 'text').map((m) => m.id))
  const audioOf = new Map<string, MessageT>()
  for (const a of audios) if (texts.has(a.reply_to) && !audioOf.has(a.reply_to)) audioOf.set(a.reply_to, a)
  const inside = new Set(audioOf.values())
  return messages.flatMap((m) => {
    if (inside.has(m)) return []
    const audio = audioOf.get(m.id)
    if (!audio) return [m]
    const had = joined.get(m)
    if (had?.audio === audio) return [had.row]
    const row = { ...m, attachments: [...m.attachments, ...audio.attachments] }
    joined.set(m, { audio, row })
    return [row]
  })
}
