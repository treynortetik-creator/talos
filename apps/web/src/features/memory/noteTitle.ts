// The title of a note that went with a message. The message carries only the note's place, so the title is read from the note itself on
// the Mac, once for each note while the app is open; until it is there, or when the Mac or the note is away, the file's name stands in.
import { frontmatterRows, MEMORY_FEATURE, type MessageRefT, splitNote } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { type TalosClient, useTalosClient } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { isDay, nameOfPath } from './notes.ts'

const known = new WeakMap<TalosClient, Map<string, string>>()
const keyOf = (r: MessageRefT) => `${r.root_id}/${r.path} ${r.sha256}`

/** The title a note was attached under, so its message shows the same words. */
export function rememberTitle(client: TalosClient, ref: MessageRefT, title: string): void {
  known.set(client, (known.get(client) ?? new Map()).set(keyOf(ref), title))
}
export const titleNow = (client: TalosClient, ref: MessageRefT): string =>
  known.get(client)?.get(keyOf(ref)) ?? nameOfPath(ref.path)

/** As the Mac names a note: its `title:`, else its first heading, else its file; a day's note is its day. */
function titleIn(text: string, path: string): string {
  const { front, body } = splitNote(text)
  const title = frontmatterRows(front).find(([key]) => key.toLowerCase() === 'title')?.[1]
  return title || /^#[ \t]+(.+?)[ \t#]*$/m.exec(body)?.[1] || nameOfPath(path)
}

export function useNoteTitle(ref: MessageRefT): string {
  const client = useTalosClient()
  const on = useFeature(MEMORY_FEATURE) === 'on'
  const [, setRead] = useState(0)
  const { root_id, path } = ref
  // biome-ignore lint/correctness/useExhaustiveDependencies: `ref` is a new object with every row; its place says which note it is
  useEffect(() => {
    if (!on || !client.memory || known.get(client)?.has(keyOf(ref)) || isDay(path)) return
    let live = true
    client.memory.read(root_id, path, 0).then(
      (r) => {
        rememberTitle(client, ref, titleIn(r.text, path))
        if (live) setRead((n) => n + 1)
      },
      () => {}, // the note is gone or not shared any more: its file's name stays
    )
    return () => {
      live = false
    }
  }, [client, on, root_id, path])
  return titleNow(client, ref)
}
