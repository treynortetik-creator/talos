// A Word, Excel or PowerPoint file is a zip of XML parts. This reads one part at a time with the browser's own inflate, and
// counts what comes out, never what the file claims, so a small file cannot unpack into something that stalls the page.

/** Why a document has no preview, in words the owner can act on. Any other error is a surprise and gets the general line. */
export class OfficeError extends Error {}

export const OFFICE_TEXT = {
  damaged: "This file is damaged, or it isn't a Word, Excel or PowerPoint file.",
  locked: 'This file has a password or was saved in an older Office format.',
  tooBig: 'This file has too much in it to preview.',
} as const

/** The most one part may unpack to, and all the different parts of one file together. */
const PART_MAX = 16 * 1024 * 1024
const TOTAL_MAX = 100 * 1024 * 1024
const ENTRIES_MAX = 10_000
/**
 * Packed bytes handed to the inflater at a time. A browser may unpack all of what it is handed before the first byte can be
 * counted, and deflate makes up to about 1000 times its input, so this keeps what is out but not yet counted to some 4 MB.
 */
const FEED = 4096

type Entry = { method: number; locked: boolean; packed: number; at: number }

/** Reads a stream up to `max` bytes; past that it stops and either keeps what it has (`cut`) or refuses. `count` hears how far it got. */
export async function readAll(
  stream: ReadableStream<Uint8Array>,
  max: number,
  cut = false,
  count?: (size: number) => void,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; cut: boolean }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let over = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.length
    count?.(size)
    if (size > max) {
      over = true
      void reader.cancel().catch(() => {})
      if (!cut) throw new OfficeError(OFFICE_TEXT.tooBig)
      break
    }
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    bytes.set(c, at)
    at += c.length
  }
  return { bytes, cut: over }
}

export type Zip = {
  has(name: string): boolean
  /** One part's bytes. `cutAt` keeps the first bytes of a longer part instead of refusing it. */
  read(name: string, cutAt?: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; cut: boolean }>
}

export function openZip(file: Uint8Array<ArrayBuffer>): Zip {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  // an OLE file: a .docx with a password is stored in one, and so is every .doc, .xls and .ppt
  if (file.length > 8 && view.getUint32(0) === 0xd0cf11e0) throw new OfficeError(OFFICE_TEXT.locked)
  const entries = new Map<string, Entry>()
  try {
    // the directory's end record is last, before a comment of at most 64 KB
    let end = file.length - 22
    while (view.getUint32(end, true) !== 0x06054b50) end-- // runs off the start (and throws) when there is none
    const count = view.getUint16(end + 10, true)
    if (count > ENTRIES_MAX) throw new OfficeError(OFFICE_TEXT.tooBig)
    let at = view.getUint32(end + 16, true)
    for (let i = 0; i < count; i++) {
      if (view.getUint32(at, true) !== 0x02014b50) throw new OfficeError(OFFICE_TEXT.damaged)
      const nameLen = view.getUint16(at + 28, true)
      entries.set(new TextDecoder().decode(file.subarray(at + 46, at + 46 + nameLen)), {
        locked: (view.getUint16(at + 8, true) & 1) === 1,
        method: view.getUint16(at + 10, true),
        packed: view.getUint32(at + 20, true),
        at: view.getUint32(at + 42, true),
      })
      at += 46 + nameLen + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
    }
  } catch (e) {
    throw e instanceof OfficeError ? e : new OfficeError(OFFICE_TEXT.damaged)
  }

  /** The most of each part that came out, refused parts too, and all of them together: a part read twice is counted once. */
  const spent = new Map<string, number>()
  let total = 0
  /** Parts are unpacked one at a time: a page asks for all its pictures at once, and each must see what the others used. */
  let last: Promise<unknown> = Promise.resolve()
  const unpack = async (name: string, cutAt?: number) => {
    const e = entries.get(name)
    if (!e) throw new OfficeError(OFFICE_TEXT.damaged)
    if (e.locked) throw new OfficeError(OFFICE_TEXT.locked)
    if (e.method !== 0 && e.method !== 8) throw new OfficeError(OFFICE_TEXT.damaged)
    const max = Math.min(cutAt ?? PART_MAX, TOTAL_MAX - total + (spent.get(name) ?? 0))
    let packed: Uint8Array<ArrayBuffer>
    try {
      const start = e.at + 30 + view.getUint16(e.at + 26, true) + view.getUint16(e.at + 28, true)
      packed = file.subarray(start, start + e.packed)
    } catch {
      throw new OfficeError(OFFICE_TEXT.damaged)
    }
    let fed = 0
    const raw = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(c) {
        if (fed < packed.length) c.enqueue(packed.slice(fed, fed + FEED))
        else c.close()
        fed += FEED
      },
    })
    const out = await readAll(
      e.method === 0 ? raw : raw.pipeThrough(new DecompressionStream('deflate-raw')),
      max,
      cutAt !== undefined,
      (size) => {
        const more = Math.max(0, size - (spent.get(name) ?? 0))
        spent.set(name, (spent.get(name) ?? 0) + more)
        total += more
      },
    ).catch((err) => {
      throw err instanceof OfficeError ? err : new OfficeError(OFFICE_TEXT.damaged)
    })
    return out
  }
  return {
    has: (name) => entries.has(name),
    read(name, cutAt) {
      const one = last.then(() => unpack(name, cutAt))
      last = one.catch(() => {}) // one part that cannot be read does not stop the next
      return one
    },
  }
}
