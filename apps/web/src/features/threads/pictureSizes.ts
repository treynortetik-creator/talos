// How large each picture of a chat turned out to be, kept on this device: the next time the chat is drawn, the picture has its place
// before it has loaded, so nothing under it moves. Per media_id, newest 500. A convenience only: every storage call is guarded, and
// without storage the sizes last as long as the page.
import type { AttachmentRefT } from '@talos-app/protocol'

const KEY = 'talos.picture-sizes'
const MAX_SIZES = 500

type Size = [width: number, height: number]
let sizes: Map<string, Size> | undefined

const fits = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0

function stored(): Map<string, Size> {
  const out = new Map<string, Size>()
  try {
    for (const [id, w, h] of JSON.parse(localStorage.getItem(KEY) ?? '[]')) if (fits(w) && fits(h)) out.set(id, [w, h])
  } catch {} // blocked storage, or a damaged value
  return out
}

/** The width and height of a picture: its message's own word, else what this device measured; undefined when neither knows. */
export function pictureSize(att: AttachmentRefT): Size | undefined {
  if (fits(att.width) && fits(att.height)) return [att.width, att.height]
  sizes ??= stored()
  return sizes.get(att.media_id)
}

/** Keeps the size a loaded picture has. An SVG's is not kept: one without a size of its own is drawn as wide as its room. */
export function rememberPicture(att: AttachmentRefT, width: number, height: number): void {
  const known = pictureSize(att)
  if (!fits(width) || !fits(height) || att.mime === 'image/svg+xml') return
  if (known?.[0] === width && known[1] === height) return
  // read again: another tab may have added its own
  const all = new Map([...(sizes ?? []), ...stored()])
  all.delete(att.media_id)
  all.set(att.media_id, [width, height])
  sizes = new Map([...all].slice(-MAX_SIZES))
  try {
    localStorage.setItem(KEY, JSON.stringify([...sizes].map(([id, size]) => [id, ...size])))
  } catch {} // no room: this page still knows them
}

/** Sign-out: the sizes name pictures of the owner's chats, so they go with them. */
export function forgetPictureSizes(): void {
  sizes = undefined
  try {
    localStorage.removeItem(KEY)
  } catch {}
}
