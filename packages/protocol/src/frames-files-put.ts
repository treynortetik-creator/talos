// Upload into a thread's folder from the Files pane (or the phone's Files sheet): the app uploads the file through the
// ordinary media path (POST /api/media, sha256 checked), then a signed `files.put` names the folder inside the thread's
// folder and the file's name. The Mac downloads the media, checks its size and sha256, and creates the file there: never
// over an existing one (a taken name becomes "name (2).ext"), never a hidden name or an instruction file, inside the same
// fence the pane reads with. Split out of frames.ts, which re-exports the frames. Like the reads, it is never stored by the
// relay: it goes to the Mac and the answer comes back to the asking socket only.
import { z } from 'zod'
import { FILES_NAME_MAX, FilesPath, filesNameHidden } from './files.ts'
import { frame, ownerFrame } from './frame-base.ts'
import { MemoryPath, MemoryRootId, ThreadId, Ulid } from './ids.ts'
import { OwnerAttachmentRef } from './models.ts'
import { THREAD_INSTRUCTION_FILES } from './thread-folder-settings.ts'

/** The Mac takes uploads into a thread's folder (a live main bridge). */
export const FILES_PUT_FEATURE = 'files-put/1'
/** The largest file one upload may put in a folder (the media path's own cap). */
export const FILES_PUT_MAX_BYTES = 50 * 1024 * 1024
/** The most bytes one device may put into thread folders in one UTC day. */
export const FILES_PUT_DAY_BYTES = 1024 * 1024 * 1024
/** How long the app and the relay wait for the Mac's answer to an upload (it fetches up to 50 MB first). */
export const FILES_PUT_ANSWER_MS = 120_000
/** How many "name (n).ext" a clash tries before it gives up. */
export const FILES_PUT_CLASH_MAX = 99

/**
 * Names an upload and an edit never take, in any letter case: the files an agent starts with as its instructions (changed in thread
 * settings) and Claude's own folder. Only those: a person's own memory.md or prompt.md is a file like any other.
 */
export const FILES_PUT_REFUSED_NAMES: readonly string[] = [
  ...THREAD_INSTRUCTION_FILES.filter(({ path }) => !path.includes('/')).map(({ path }) => path.toLowerCase()),
  'agents.override.md',
  'worker.md',
  '.claude',
]

/** What the Mac says, in one place. */
export const FILES_PUT_WORDING = {
  notReady: 'Your Mac isn’t ready to accept files. Try again in a moment.',
  badName: "That name can't be used for a file here. Rename it and try again.",
  instructions: 'Instruction files are edited in thread settings, not uploaded.',
  protectedName: 'That name is reserved. Choose a different file.',
  folder: 'Talos can’t save files there. Choose another folder.',
  tooLarge: 'That file is too large. Choose a file up to 50 MB.',
  budget: 'This Mac has reached its daily file limit. Try again tomorrow.',
  clash: 'Too many files have that name. Rename the file and try again.',
  download: "Your Mac couldn't fetch that file. Try again.",
  failed: 'Your Mac couldn’t save that file. Check that it has free space, then try again.',
} as const

const Upload = ownerFrame('files.put', {
  request_id: Ulid,
  thread_id: ThreadId,
  /** The folder inside the thread's folder ('' = the folder itself), as the pane lists it. */
  dir: FilesPath,
  /** The file's name in that folder: one plain name. */
  /** At most 200 characters, as the media ref's own name. */
  name: z.string().min(1).max(200),
  media: OwnerAttachmentRef,
})

/** The file as created: `name` is the one it got (another than asked when that was taken). */
const Created = frame('files.put_result', {
  request_id: Ulid,
  thread_id: ThreadId,
  dir: FilesPath,
  name: z.string().min(1).max(FILES_NAME_MAX),
  size: z.number().int().min(0),
})

/** An edit and an upload have disjoint signed shapes. No media reference can replace a file. */
export const FILES_EDIT_FEATURE = 'files-edit/1'
export const EDIT_REFUSED = "This file can't be changed here."

/** A text area normalizes newlines. Only open text whose line endings can be restored exactly. */
export function editableLineEndings(text: string): boolean {
  if (!text.includes('\r') || !text.includes('\n')) return true
  const rest = text.replaceAll('\r\n', '')
  return !rest.includes('\r') && !rest.includes('\n')
}

export const EDIT_MAX = 1024 * 1024
export const EDIT_CHUNK = 168 * 1024

/** Documents only. Instruction files have their own editor and access rules. */
export function editableDocument(path: string): boolean {
  const parts = path.normalize('NFKC').toUpperCase().toLowerCase().split('/')
  const name = parts.at(-1)
  return (
    !!name &&
    !parts.some(filesNameHidden) &&
    !/\.(state|compact)\.md$/.test(name) &&
    /\.(txt|text|md|markdown|mdx)$/.test(name) &&
    !FILES_PUT_REFUSED_NAMES.includes(name)
  )
}

const target = z.union([
  z.strictObject({ thread_id: ThreadId, path: FilesPath }),
  z.strictObject({ root_id: MemoryRootId, path: MemoryPath }),
])
export type DocumentTarget = z.infer<typeof target>
const digest = z.string().regex(/^[0-9a-f]{64}$/)
// The first signed read carries the list when available. Only a signed request can fetch a part.
const version = z.strictObject({
  id: z.union([Ulid, z.literal('original')]),
  time: z.int().min(0).max(8640000000000000),
  size: z.int().min(0).max(EDIT_MAX),
})
export const DocumentHistory = z.object({ base: digest, versions: z.array(version).min(1).max(20) })
export type DocumentHistoryT = z.infer<typeof DocumentHistory>
export type DocumentVersion = z.infer<typeof version>
const part = {
  request_id: Ulid,
  version,
  offset: z.int().min(0).max(EDIT_MAX),
}
const VersionRead = ownerFrame('files.put', { ...part, target })
const data = z
  .string()
  .max((EDIT_CHUNK * 4) / 3)
  .regex(/^[A-Za-z0-9_-]*$/)
export const VersionPart = frame('files.put_result', { ...part, sha: digest, data })

const Edit = ownerFrame('files.put', {
  request_id: Ulid,
  edit_id: Ulid,
  target,
  base_sha: digest,
  sha: digest,
  offset: z.int().min(0).max(EDIT_MAX),
  last: z.boolean(),
  data,
})
const Edited = frame('files.put_result', {
  request_id: Ulid,
  edit_id: Ulid,
  received: z.int().min(0).max(EDIT_MAX),
  saved_sha: digest.nullable(),
})
export const FilesPutFrame = z.union([Upload, Edit, VersionRead])
export const FilesPutResultFrame = z.union([Created, Edited, VersionPart])
