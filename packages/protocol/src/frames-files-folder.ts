// A folder dropped on a thread in the Mac app (docs/internal/SECURITY-DETAILS.md "A dropped folder"): the app names the drop by the
// random id its own Mac app gave it, signed by the owner's device. Only that Mac's app reads the folder; its bridge gets the finished copy. The answer names the folders above it. The Mac first counts it (`op: 'count'`: nothing is copied), and after the owner
// pressed "Give it to Talos" it copies it (`op: 'copy'`) into a new folder in the thread's folder. No file goes through the
// relay: the bytes never leave the Mac. The bridge says it can do this in its `workers.status` (`folder_drop`). Like an upload
// (frames-files-put.ts) neither frame is stored by the relay.
import { z } from 'zod'
import { FILES_NAME_MAX } from './files.ts'
import { frame, ownerFrame } from './frame-base.ts'
import { FolderDropId, ThreadId, Ulid } from './ids.ts'

/** The most one dropped folder may hold; past any of these nothing is copied. */
export const FILES_FOLDER_MAX_FILES = 2000
export const FILES_FOLDER_MAX_BYTES = 500 * 1024 * 1024
export const FILES_FOLDER_MAX_DEPTH = 20
/** What must stay free on the disk after the copy. */
export const FILES_FOLDER_KEEP_FREE_BYTES = 5 * 1024 * 1024 * 1024
/** How long the app and the relay wait for the answer (a copy reads and writes up to 500 MB). */
export const FILES_FOLDER_ANSWER_MS = 300_000
/** The same for a count, which only looks at names and sizes. */
export const FILES_FOLDER_COUNT_MS = 60_000

/** What the Mac says, in one place. */
export const FILES_FOLDER_WORDING = {
  notReady: 'Your Mac isn’t ready to copy folders. Try again in a moment.',
  again: "Talos couldn't tell which folder that was. Drop it again.",
  notThere: "Talos can't find that folder on the Mac it works on.",
  refused: 'That folder contains private files. Choose another folder.',
  notLocal: "That folder isn't on this Mac. Copy it to your Mac first, then drop it again.",
  inCloud: 'That folder is in iCloud. Copy it to your Mac first, then drop it again.',
  /** The app couldn't read it, or nothing moved for a while: one way out that works whatever the reason was. */
  noAccess: "Talos couldn't read that folder. Open it and drop the files that are in it here instead.",
  tooBig: 'That folder is too large. Choose up to 2,000 files totaling 500 MB or less.',
  empty: "There's nothing in that folder that Talos can copy.",
  inside: "That folder is already in this thread's folder.",
  holds: 'This folder contains the thread’s own folder. Drop just the files you need.',
  otherDisk: 'The folders are on different disks. Drop just the files you need.',
  diskFull: 'Talos keeps 5 GB free on this Mac. Free some space and try again.',
  badName: "A folder with that name can't be copied here. Rename it and try again.",
  clash: 'Too many folders have that name. Rename the folder and try again.',
  changed: 'That folder changed while it was being copied. Nothing was added. Try again.',
  slow: 'The copy took too long. Drop fewer files at a time.',
  busy: 'Talos is still copying another folder. Try again in a moment.',
  failed: 'Your Mac couldn’t copy that folder. Try dropping the files inside it.',
} as const

export const FilesFolderFrame = ownerFrame('files.folder', {
  request_id: Ulid,
  thread_id: ThreadId,
  op: z.enum(['count', 'copy']),
  drop: FolderDropId,
})

/**
 * What was counted, or copied. A copy is answered with `count` when the folder is no longer what was counted: nothing was copied, and the
 * owner is asked again. `name` is the folder's name; after a copy the one it got (another when that was taken).
 */
export const FilesFolderResultFrame = frame('files.folder_result', {
  request_id: Ulid,
  thread_id: ThreadId,
  op: z.enum(['count', 'copy']),
  name: z.string().min(1).max(FILES_NAME_MAX),
  /** Where the counted folder is, for the owner to see: the folders above it, from the home folder on ("Documents › Kitchen"); empty in the home folder itself, words for the top of the disk. */
  place: z.string().max(1024),
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  /** Private or hidden files and folders, and links, that stay out. A folder left out counts as one. */
  left_out: z.number().int().min(0),
})
