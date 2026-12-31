// Which folders thread sessions may look up notes in, picked in Settings (owner, 2026-11-15; until then only `talos-app memory init`
// in a terminal set them). Split out of frames.ts, which re-exports them. Both are signed requests answered on the bridge's
// read queue, like agents_md.*: the relay never stores or replays them, it passes them to the Mac and back to the asking
// socket. The Mac checks every name against its own listing of the agent folder at write time; a name is never joined onto a
// path before that check. The agent folder's own path never leaves the Mac.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { Sha256Ref, Ulid } from './ids.ts'

/** The Mac answers `memory.folders` / `memory.roots_set`: Settings shows the folder picker only then. */
export const MEMORY_ROOTS_FEATURE = 'memory-roots/1'
/** As many folders as memory.json takes (bridge memory/config.ts MAX_ROOTS). */
export const MEMORY_ROOTS_MAX = 20
/** The most folders one answer lists. */
export const MEMORY_FOLDERS_LIST_MAX = 200
/** A folder's notes are counted up to this many (the list must stay quick: it runs on the Mac's read queue). */
export const MEMORY_FOLDER_NOTES_MAX = 1000

/** A folder directly in the agent folder, by name only. Shape only here: the Mac decides whether it is one of its own. */
export const MemoryFolderName = z
  .string()
  .min(1)
  .max(255)
  .refine((n) => !n.includes('/') && !n.includes('\0') && n !== '.' && n !== '..', 'a folder name, not a path')

export const MEMORY_ROOTS_WORDING = {
  notSetUp: 'Memory needs an agent folder. Choose one in Talos on your Mac.',
  unknown: "One of those folders isn't in your agent folder anymore. Pick again.",
  saveFailed: 'Your Mac couldn’t save the folder choice. Try again in a moment.',
  saved: 'Saved. Thread sessions can now look up notes in these folders.',
  nestedKept: 'Saved. None of these folders are picked now; a folder set up at your Mac stays on.',
  off: "No folders picked, so thread sessions can't look up notes. Pick a folder to turn it back on.",
  broken:
    "Your Mac's memory settings file has a mistake in it. Fix it at your Mac (talos-app memory show says what), then pick here.",
} as const

/** The folders the owner can pick from, and the ones picked now. Answered by `memory.folders_result`. */
export const MemoryFoldersFrame = ownerFrame('memory.folders', {
  request_id: Ulid,
})

/**
 * Thread sessions may look up notes in exactly these folders (each a name from the last listing), and the lookup is on; an
 * empty list turns it off. The owner's own signed choice: no confirm. Answered by `memory.folders_result` with `saved`.
 */
export const MemoryRootsSetFrame = ownerFrame('memory.roots_set', {
  request_id: Ulid,
  names: z.array(MemoryFolderName).max(MEMORY_ROOTS_MAX).optional(),
  // A separate signed choice. Saving it never changes the picked folders.
  overnight: z.strictObject({ enabled: z.boolean(), base_etag: Sha256Ref }).optional(),
}).refine((f) => (f.names === undefined) !== (f.overnight === undefined))

export const OvernightNotes = z.strictObject({
  enabled: z.boolean(),
  job_enabled: z.boolean(),
  brief_enabled: z.boolean(),
  awake: z.boolean(),
  etag: Sha256Ref,
})
export type OvernightNotesT = z.infer<typeof OvernightNotes>

export const MemoryFolderInfo = z
  .object({
    name: MemoryFolderName,
    /** Notes the Memory screen would show from it (the always-on denylist and private markers applied), counted up to
     * MEMORY_FOLDER_NOTES_MAX. */
    notes: z.number().int().min(0),
  })
  .strict()

/**
 * The Mac's list of notes a message is matched against: `empty` when it holds no note of the picked folders, `missing` when it could
 * not be built. Anything but `ok` means no message brings up a note.
 */
export const MemoryIndexInfo = z.object({
  state: z.enum(['ok', 'empty', 'missing']),
  notes: z.number().int().min(0),
})
export type MemoryIndexInfoT = z.infer<typeof MemoryIndexInfo>

/**
 * The agent folder's own folders, by name, and which are picked. `saved` answers a `memory.roots_set` that was written;
 * `error` is a plain line for the owner (MEMORY_ROOTS_WORDING) when it was not, or when there is nothing to list.
 */
export const MemoryFoldersResultFrame = frame('memory.folders_result', {
  request_id: Ulid,
  folders: z.array(MemoryFolderInfo).max(MEMORY_FOLDERS_LIST_MAX),
  chosen: z.array(MemoryFolderName).max(MEMORY_ROOTS_MAX),
  /** Memory browsing is on (the Mac's switch). */
  enabled: z.boolean(),
  /** Absent when Memory or the note lookup is off, and from an older Mac. */
  index: MemoryIndexInfo.optional(),
  overnight: OvernightNotes.optional(),
  saved: z.boolean().optional(),
  error: z.string().max(300).optional(),
})
