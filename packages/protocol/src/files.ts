// The Files pane: a read-only look at a thread's folder (the thread's own `session_opts.cwd`, or the agent folder). The app
// names a THREAD and a path inside its folder with a signed `files.list` or `files.read`; the Mac decides which folder that
// is, and refuses anything whose real path leaves it, any hidden name (a dot-name, so .env* and .git too, or node_modules)
// and anything that is not a plain folder or file. The refusals live on the Mac (apps/bridge/src/files); this file is the
// wire shape and the words both sides use.
import { z } from 'zod'

/** The Mac shows a thread's files. Advertised by a live main bridge. */
export const FILES_FEATURE = 'files/1'

/** The most entries one listing carries; the rest are counted in `more`. */
export const FILES_LIST_MAX = 1000
/** The longest name sent (a file system allows 255 bytes; longer names are left out). */
export const FILES_NAME_MAX = 255
/** The longest path inside the folder the app may name. */
export const FILES_PATH_MAX = 1024
/** One `files.file` carries at most this much text; the app asks again from `next_offset` for more. */
export const FILES_TEXT_CHUNK = 160 * 1024
/** A text file is shown up to this many bytes; past it the answer says `truncated`. */
export const FILES_TEXT_MAX = 2 * 1024 * 1024
/** An image is previewed only up to this size. */
export const FILES_IMAGE_MAX = 10 * 1024 * 1024
/** A PDF is opened in the viewer only up to this size. */
export const FILES_PDF_MAX = 25 * 1024 * 1024
/** What is inside a ZIP: at most this many of its files are listed (fewer when one answer is full); the rest are counted. */
export const FILES_ZIP_ENTRIES_MAX = 2048
/** A ZIP's own list of files is read only up to this size. */
export const FILES_ZIP_DIRECTORY_MAX = 4 * 1024 * 1024
/** A Word, Excel or PowerPoint file (.docx, .xlsx, .pptx) is previewed only up to this size. */
export const FILES_OFFICE_MAX = 25 * 1024 * 1024
/** The Mac gives a listing or a read this long before it says it took too long. */
export const FILES_TIME_MS = 3000

/** Names never shown or opened, at any depth (dot-names are hidden too: see `filesNameHidden`). */
export const FILES_HIDDEN_NAMES: readonly string[] = ['node_modules']

/** True for a name the Files pane never shows or opens: a dot-name (.env, .env.local, .git, .ssh...) or node_modules. */
export function filesNameHidden(name: string): boolean {
  return name.startsWith('.') || FILES_HIDDEN_NAMES.includes(name)
}

/** What the Mac says, in one place. The refusal is the same for a missing path and a refused one: no oracle. */
export const FILES_WORDING = {
  refused: 'Talos can’t show that file here. Choose another file in this thread’s folder.',
  noAccess: "macOS hasn't given Talos access to this folder.",
  notReady: 'Your Mac isn’t ready to show files. Try again in a moment.',
  slow: 'This folder is slow to open. Try again in a moment.',
  noFolder: 'This thread’s folder is missing. Choose another folder in thread settings.',
  hiddenRoot: 'This thread uses a private folder. Choose another folder in thread settings.',
  tooBig: 'This image is too big to preview. Open it on your Mac.',
  pdfTooBig: 'This PDF is too big to preview. Open it on your Mac.',
  officeTooBig: 'This file is too big to preview. Open it on your Mac.',
  /** Goes with every previewable Office file, for an app from before the preview; an app that has it never shows this. */
  office: "Talos can't preview Word, Excel or PowerPoint files yet. Open it from your Mac.",
  officeOther:
    "Talos can't preview this kind of document. Open it on your Mac, or save a copy as a .docx, .xlsx or .pptx file.",
  binary: 'Talos can’t preview this file. Open it on your Mac.',
  zipTooBig: 'This ZIP holds too many files to list here. Open it on your Mac.',
  zipLocked: 'This ZIP is locked, and hides the names of its files too. Open it on your Mac with its password.',
  zipUnreadable:
    "Talos couldn't read this ZIP. It may be damaged or only partly downloaded. Try opening it on your Mac.",
  more: (n: number) => `${n} more not shown`,
  partial: 'Only part of this folder fits here. Open it on your Mac to see everything.',
} as const

/** A path inside the thread's folder: '' is the folder itself, else names joined by '/' (no leading '/'). */
export const FilesPath = z.string().max(FILES_PATH_MAX)

/** One entry of a listed folder: a folder or a file, by name. `size` for a file. */
export const FilesEntry = z.strictObject({
  name: z.string().min(1).max(FILES_NAME_MAX),
  kind: z.enum(['dir', 'file']),
  size: z.number().int().min(0).optional(),
})
export type FilesEntryT = z.infer<typeof FilesEntry>

/** One file or folder inside a ZIP. `path` has no trailing '/'; `modified` is the ZIP's wall-clock time, with no zone. */
export const FilesZipEntry = z.strictObject({
  path: z.string().min(1).max(FILES_PATH_MAX),
  dir: z.boolean(),
  size: z.number().int().min(0),
  modified: z
    .string()
    .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/)
    .nullable(),
})
export type FilesZipEntryT = z.infer<typeof FilesZipEntry>

/** Any control character (Unicode category Cc). */
const CONTROL = /\p{Cc}/u

/**
 * Whether a path inside a ZIP is shown, one rule for the Mac and the app: `hidden` for the names a folder hides too (in any
 * letter case, and in a Windows path with backslashes), `odd` for one that can't be shown as a path.
 */
export function filesZipPath(path: string): 'ok' | 'hidden' | 'odd' {
  if (path.length > FILES_PATH_MAX || CONTROL.test(path)) return 'odd'
  if (path.split('/').some((p) => p === '' || p === '.' || p === '..')) return 'odd'
  const hidden = path.split(/[/\\]/).some((p) => p !== '.' && p !== '..' && filesNameHidden(p.toLowerCase()))
  return hidden ? 'hidden' : 'ok'
}

/** How the viewer shows a file. An open string on the wire: a newer Mac's new kind shows as `binary`, it does not drop the frame. */
export const FILES_KINDS = ['text', 'image', 'pdf', 'office', 'zip', 'binary'] as const

/** `path` split into names, or null when it is not one this protocol allows (empty segments, '.', '..', a leading '/'). */
export function filesPathParts(path: string): string[] | null {
  if (path === '') return []
  if (path.length > FILES_PATH_MAX || path.startsWith('/') || path.endsWith('/')) return null
  const parts = path.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.length > FILES_NAME_MAX)) return null
  return parts
}
