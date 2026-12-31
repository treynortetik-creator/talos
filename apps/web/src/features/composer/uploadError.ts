// What to tell the owner when an attachment upload fails: the real reason when the server or bridge gave one
// (a full disk, a size cap, a rate limit), else a plain "Couldn't upload".
import {
  FILES_FOLDER_MAX_BYTES,
  type Host,
  MAX_MESSAGE_FILE_BYTES,
  messageFilesFit,
  RELAY_STORAGE_LOW,
} from '@talos-app/protocol'
import { TalosClientError } from '../../lib/client.ts'
import { placeWords } from '../../lib/hostWords.ts'
import { HttpError } from '../../lib/http.ts'
import { canDropFolder } from '../../lib/native/folderDrop.ts'
import { isPlainReason } from '../../lib/plainReason.ts'
import { getKnownLimits } from '../health/limits.ts'

export const TOO_BIG = 'Too big to send (max 50 MB)'
/**
 * The same note with the relay's real cap when it has told us (Health status), else the old 50 MB wording. In the Mac app, a file
 * that a folder drop can still take (500 MB at most) also says what to do: a folder goes straight from the disk, with no per-file cap.
 */
export const tooBigNote = (size?: number): string => {
  const mb = getKnownLimits().uploadMaxMb
  const note = mb === undefined ? TOO_BIG : `Too big to send (max ${mb} MB)`
  return size !== undefined && size <= FILES_FOLDER_MAX_BYTES && canDropFolder()
    ? `${note}. Put it in a folder and drop the folder here.`
    : `${note}. Choose a smaller file.`
}
export const isTooBigNote = (note: string | undefined): boolean => note?.startsWith('Too big to send') === true

const PREFIX = "Couldn't upload"
const say = (reason: string) => `${PREFIX}: ${reason}`

/** The relay's error codes, in words. A code not listed here is never shown as it is. */
const KNOWN: Record<string, string> = {
  too_large: TOO_BIG, // replaced by tooBigNote() below
  // the relay's two upload limits: an hourly count of uploads, and a daily total in megabytes
  rate_limited: say('hourly upload limit reached, try again in a while'),
  daily_limit: say('daily upload limit reached. Try again tomorrow'),
  request_timeout: say('it took too long, try again'),
  bad_request: say('the server couldn’t accept this file. Remove it and choose it again'),
  unsupported_media_type: say("this file type isn't supported. Choose another format"),
  file_type_not_allowed: say("this file type isn't supported. Choose another format"),
  csrf_content_type: say('the app and the server are out of step, reload the app and try again'),
  csrf_header: say('your sign-in looks out of date, reload the app and try again'),
  csrf_origin: say('your sign-in looks out of date, reload the app and try again'),
  unauthorized: say('you were signed out, sign in again'),
  device_not_pinned: say('this device needs approval. Confirm it on your Mac'),
  'sha256 mismatch': say('the file changed on its way up, try again'),
  no_space_left_on_device: say('the Mac is out of space. Free up space on your Mac'),
  [RELAY_STORAGE_LOW.error]: say(RELAY_STORAGE_LOW.message),
}

/** A retry would send exactly the same file. Older drafts have the shorter wording. */
export function needsAnotherFile(note?: string): boolean {
  return (
    isTooBigNote(note) ||
    Boolean(
      note?.startsWith(say('the file was empty or unreadable')) ||
        note === KNOWN.bad_request ||
        note?.startsWith(say("this file type isn't supported")),
    )
  )
}

/** A reason from the server: a known code in words, a sentence as it is, an unknown code not at all. */
function reasonText(v: string): string | undefined {
  const t = v.trim()
  if (!t) return undefined
  const known = Object.hasOwn(KNOWN, t) ? KNOWN[t] : undefined
  if (known) return known
  return isPlainReason(t) && t.length <= 140 && /\s/.test(t) ? say(t) : undefined
}

/** An HTTP body's reason, only when it is a code we know: any other text of a server or a proxy is not for a person. */
function bodyReason(body: unknown): string | undefined {
  const b = (body && typeof body === 'object' ? body : { error: body }) as Record<string, unknown>
  for (const v of [b.message, b.reason, b.detail, b.error])
    if (typeof v === 'string' && Object.hasOwn(KNOWN, v.trim())) return KNOWN[v.trim()]
  return undefined
}

/** `undefined` means "no specific reason": the chip falls back to "Couldn't upload". */
export function uploadFailureNote(e: unknown, host: Host | null = 'mac'): string | undefined {
  const note = macUploadFailureNote(e)
  return note === undefined ? undefined : placeWords(note, host)
}

function macUploadFailureNote(e: unknown): string | undefined {
  if (e instanceof TalosClientError) {
    if (e.code === 'too_large') return tooBigNote()
    const said = e.message && e.message !== e.code ? reasonText(e.message) : undefined
    return said ?? (Object.hasOwn(KNOWN, e.code) ? KNOWN[e.code] : undefined)
  }
  if (e instanceof HttpError) {
    if (e.status === 413) return tooBigNote()
    if (e.status === 415) return KNOWN.unsupported_media_type
    // the relay names which limit (hourly or daily); with no body, say only that it was a limit
    if (e.status === 429) return bodyReason(e.body) ?? say('upload limit reached, try again later')
    const r = bodyReason(e.body)
    if (r) return r
    if (e.status === 507) return say('the server is out of space. Ask whoever runs it to add storage')
    if (e.status >= 500) return say('the server had a problem, try again in a minute')
  }
  return undefined
}

/** Folders have no bytes to send; the browser lists them as empty "files". Keep real files only, and say how many folders were there. */
export function droppedFiles(dt: DataTransfer): { files: File[]; folders: number } {
  const files: File[] = []
  let folders = 0
  const items = Array.from(dt.items ?? [])
  if (items.length > 0 && items.some((i) => i.kind === 'file')) {
    for (const it of items) {
      if (it.kind !== 'file') continue
      const entry = (
        it as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }
      ).webkitGetAsEntry?.()
      if (entry?.isDirectory) {
        folders++
        continue
      }
      const f = it.getAsFile()
      if (f) files.push(f)
    }
    return { files, folders }
  }
  return { files: Array.from(dt.files ?? []), folders }
}

/** A dropped folder was left out; files dropped with it are added. */
export const FOLDER_WORDS = "Folders can't be added yet, but the files inside can."

/** A pasted folder: the Mac app only learns where a folder is from a drop, so there the line says to drag it. */
export const FOLDER_PASTE_WORDS = "A folder can't be pasted. Drag it here instead."
export const pastedFolderNote = (): string => (canDropFolder() ? FOLDER_PASTE_WORDS : FOLDER_WORDS)

/** Copying files in Finder also puts their names on the clipboard as text, one a line: true when the text is only that. */
export const onlyFileNames = (text: string, files: File[]): boolean => {
  const names = new Set(files.map((f) => f.name.normalize('NFC')))
  return text.split(/[\r\n]+/).every((line) => line === '' || names.has(line.normalize('NFC')))
}

export const FILE_BUDGET = 'These files are too large for one message. Send them separately.'
const PICTURE_BUDGET = 'Only 10 pictures fit in one message. Send the rest separately.'

export function fileBudgetNote(files: Parameters<typeof messageFilesFit>[0]): string | undefined {
  if (messageFilesFit(files)) return
  return files.reduce((total, f) => total + Math.max(0, f.size), 0) > MAX_MESSAGE_FILE_BYTES
    ? FILE_BUDGET
    : PICTURE_BUDGET
}

/** Files past what one message carries were not added (picked, pasted, dropped, or the text file). */
export const notAddedWords = (left: number, limit: number): string =>
  `Only ${limit} files fit in one message. ${left} ${left === 1 ? 'was' : 'were'} not added. Send the rest separately.`

/** More files in the box than one message carries (files taken back with Edit, on top of those added): Send says how many to remove. */
export const removeToSendWords = (over: number, limit: number): string =>
  `Only ${limit} files fit in one message. Remove ${over} to send.`

/** The same for notes from Memory, which are counted apart from the files. */
export const MAX_MESSAGE_NOTES = 5
export const removeNotesToSendWords = (over: number): string =>
  `Only ${MAX_MESSAGE_NOTES} notes fit in one message. Remove ${over} to send.`

/** The words of a long message could not be kept aside, so nothing was moved out of the box. */
export const COULDNT_SAVE_WORDS = "Couldn't save your message. Try again."

/** True for the lines about a folder or how many files fit: they are about this box's files, so they go when a file is removed. */
export const isFilesLine = (e: string): boolean =>
  e === FOLDER_WORDS ||
  e === FOLDER_PASTE_WORDS ||
  /^Only \d+ files fit in one message\./.test(e) ||
  e.startsWith('These files are too large for one message.') ||
  e.startsWith('Only 10 pictures fit in one message.') ||
  isTooBigNote(e)
