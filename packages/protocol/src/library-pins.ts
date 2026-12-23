// Library pins (#1819): documents and files the owner pinned from a chat card. They are kept in config.json (`library_pins`), the
// same store every device already syncs, so a pin made on the Mac shows on the phone. Pins are the owner's: the agent reads them
// through the `library_pinned` tool and never writes them. Read leniently: an entry that is not valid is dropped (the other pins
// and the whole config survive), a repeated id keeps its first entry, and entries past LIBRARY_PINS_MAX are ignored. What is dropped
// here is only not shown: a save leaves it in config.json (apps/bridge/src/keep-unknown.ts).
import { z } from 'zod'
import { IsoTs, MediaId, PageId } from './ids.ts'

/** The most pins one owner keeps. */
export const LIBRARY_PINS_MAX = 200
const TITLE_MAX = 200

/** Where the app opens a pin: `/p/<id>` for a page, `/media/<id>` for a file. */
export const pinPathOf = (kind: 'file' | 'page', id: string) => (kind === 'page' ? `/p/${id}` : `/media/${id}`)

const pinFields = {
  id: z.string().min(1).max(120),
  kind: z.enum(['file', 'page']),
  title: z.string().min(1).max(TITLE_MAX),
  path: z.string().min(1).max(300),
  pinned_at: IsoTs,
  /** A file pin's type and size (from its card), so the Library can open it the way the file list does. Absent on an older pin. */
  mime: z.string().min(1).max(200).optional(),
  size: z.number().int().min(0).optional(),
}

/** The id fits the kind (a media id for a file, a page id for a page) and `path` is exactly where the app opens it. */
function fitsKind(p: { id: string; kind: 'file' | 'page'; path: string }): boolean {
  const idOk = (p.kind === 'page' ? PageId : MediaId).safeParse(p.id).success
  return idOk && p.path === pinPathOf(p.kind, p.id)
}
const FITS = { message: 'id or path does not fit the kind' }

/**
 * One pin. `id` is the file's media id or the page's id (so pinning twice is one pin); `path` is where the app opens it
 * (`/media/<id>` for a file, `/p/<id>` for a published page), which an agent can quote back to the owner. This is the READ shape:
 * an unknown key is stripped (not a reason to drop the pin), so the config's keep-unknown step can put it back on the next write.
 */
export const LibraryPin = z.object(pinFields).refine(fitsKind, FITS)
/** The WRITE shape: the same, and no unknown key. */
const LibraryPinWrite = z.strictObject(pinFields).refine(fitsKind, FITS)
export type LibraryPinT = z.infer<typeof LibraryPin>

export const LibraryPinList = z
  .unknown()
  .transform((raw): LibraryPinT[] => {
    if (!Array.isArray(raw)) return []
    const out: LibraryPinT[] = []
    for (const x of raw) {
      const p = LibraryPin.safeParse(x)
      if (!p.success || out.some((o) => o.id === p.data.id)) continue
      out.push(p.data)
      if (out.length === LIBRARY_PINS_MAX) break
    }
    return out
  })
  .default([])

/** A pin's title: one line, trimmed, capped; a name that is only blanks reads "Untitled". */
export function pinTitleOf(name: string): string {
  const one = name.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX).trim()
  return one || 'Untitled'
}

/** The list with `pin` first (newest first). Already pinned: the list is unchanged. At the cap: `null` (nothing is evicted). */
export function pinsWith(pins: readonly LibraryPinT[], pin: LibraryPinT): LibraryPinT[] | null {
  if (pins.some((p) => p.id === pin.id)) return [...pins]
  if (pins.length >= LIBRARY_PINS_MAX) return null
  return [pin, ...pins]
}

/** The list without the pin `id`. */
export function pinsWithout(pins: readonly LibraryPinT[], id: string): LibraryPinT[] {
  return pins.filter((p) => p.id !== id)
}

/** Whether a list is fit to be saved: every entry valid, no id twice, within the cap. (Reading is lenient; writing is not.) */
export function libraryPinsWritable(v: unknown): boolean {
  if (v === null) return true
  if (!Array.isArray(v) || v.length > LIBRARY_PINS_MAX) return false
  const ids = new Set<string>()
  for (const x of v) {
    const p = LibraryPinWrite.safeParse(x)
    if (!p.success || ids.has(p.data.id)) return false
    ids.add(p.data.id)
  }
  return true
}
