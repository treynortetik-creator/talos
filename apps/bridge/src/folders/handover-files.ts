// The files that come along when the owner makes a thread a project (packages/protocol/src/projects.ts HANDOVER_FILES_KEY): copied into the
// project's folder beside its note, never moved, never over a file that is there. Only what the owner ticked, and only from two places: the
// agent's folder, behind the Files pane's own fence (FilesService.fencedFile: nothing hidden, no secrets, no link that leads out), or an
// attachment of this very thread, found in the Mac's own history. One that can't come refuses the whole change.
// The sentences are the owner's: the app shows them as they are, so a file is named without its ending (a dot would read as code there).
// They can be large, so they are copied first, into a folder of Talos's own and without stopping anything else (ComingAside); only then does
// the change take its turn, and moving them into the project is a matter of names.
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  fsync,
  mkdirSync,
  mkdtempSync,
  read,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  write,
} from 'node:fs'
import { basename, extname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  AttachmentRef,
  type AttachmentRefT,
  FILES_PUT_CLASH_MAX,
  HANDOVER_FILES_BYTES,
  HANDOVER_FILES_KEY,
  HANDOVER_FILES_MAX,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { clashName, isInstructions, plainUploadName } from '../files/put.ts'
import { say } from '../owner-words.ts'
import { realFileSync } from '../real-file.ts'
import { openLooked, openResolvedNoFollow } from '../safe-open.ts'
import { isStopping } from '../stopping.ts'

/** `from`: its real path. `name`: what it is called in the project. `was`: the path the note may know it by. */
export type ComingFile = { from: string; name: string; was: string }
/** `copy`: where its copy waits. */
export type CopiedFile = ComingFile & { copy: string }

const readP = promisify(read)
const writeP = promisify(write)
const fsyncP = promisify(fsync)

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const called = (name: string) =>
  `“${name
    .slice(0, name.length - extname(name).length)
    .replace(/[^\p{L}\p{N} '’()-]+/gu, ' ')
    .trim()}”`
const cantCome = (name: string) =>
  `The file ${called(name)} can't be copied, so nothing was moved. Untick it and try again.`
const NO_ROOM = () =>
  say({
    mac: "There isn't enough free space on your Mac for these files, so nothing was moved. Untick some and try again.",
    linux:
      "There isn't enough free space on your computer for these files, so nothing was moved. Untick some and try again.",
  })
const TOO_BIG = `Together these files are bigger than ${HANDOVER_FILES_BYTES / 1024 ** 3} GB, so nothing was moved. Untick the biggest and copy it yourself.`

/** An attachment of this thread, as the Mac's history has it. */
function attachmentOf(ctx: BridgeContext, threadId: string, mediaId: string): AttachmentRefT | null {
  const rows = ctx.store.db
    .query<{ json: string }, [string, string]>('SELECT json FROM messages WHERE thread_id = ? AND instr(json, ?) > 0')
    .all(threadId, `"${mediaId}"`)
  for (const r of rows) {
    const atts = (JSON.parse(r.json) as { attachments?: unknown }).attachments
    const ref = Array.isArray(atts) ? atts.find((a) => isObject(a) && a.media_id === mediaId) : undefined
    const ok = AttachmentRef.safeParse(ref)
    if (ok.success) return ok.data
  }
  return null
}

/** The ticked files of a patch by their thread, each found and judged; nothing is copied yet. */
export async function comingFiles(
  ctx: BridgeContext,
  patch: Record<string, unknown>,
): Promise<{ issue: string } | { files: Map<unknown, ComingFile[]> }> {
  const files = new Map<unknown, ComingFile[]>()
  for (const t of Array.isArray(patch.threads) ? patch.threads : []) {
    if (!isObject(t) || !(HANDOVER_FILES_KEY in t)) continue
    const asked = t[HANDOVER_FILES_KEY]
    if (!Array.isArray(asked) || asked.length > HANDOVER_FILES_MAX || typeof t.id !== 'string')
      return { issue: `At most ${HANDOVER_FILES_MAX} files can come along. Untick some.` }
    const found: ComingFile[] = []
    for (const a of asked) {
      const path = isObject(a) && typeof a.path === 'string' ? a.path : null
      const media = isObject(a) && typeof a.media_id === 'string' ? a.media_id : null
      let name = path ? basename(path) : 'attachment'
      try {
        if (path !== null) {
          // the agent's folder is what the main agent's own thread shows
          const from = await ctx.files?.fencedFile(ctx.config.config.default_thread, path)
          if (!from) return { issue: cantCome(name) }
          found.push({ from, name, was: from })
          continue
        }
        const ref = media === null ? null : attachmentOf(ctx, t.id, media)
        if (!ref) return { issue: cantCome(name) }
        name = ref.name
        const from = realFileSync(await ctx.media.original(ref))
        found.push({ from, name: plainUploadName(name) ?? `attachment${extname(from)}`, was: basename(from) })
      } catch {
        return { issue: cantCome(name) }
      }
    }
    files.set(t.id, found)
  }
  return { files }
}

/** The folders in use by this process: what else lies beside them was left by one that ended in the middle. */
const inUse = new Set<string>()

/** A folder of its own under `root` (on the disk of the home folder, as every project is) for the copies of one change. */
export class ComingAside {
  private readonly dir: string

  constructor(root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    for (const f of readdirSync(root)) {
      const left = join(realpathSync(root), f)
      if (!inUse.has(left)) rmSync(left, { recursive: true, force: true })
    }
    this.dir = mkdtempSync(join(realpathSync(root), 'files-'))
    inUse.add(this.dir)
  }

  /** Copies every file here, or says which one can't come. `stop` is asked between the pieces. */
  async copy(
    files: ReadonlyMap<unknown, readonly ComingFile[]>,
    stop: () => void = () => {},
  ): Promise<{ issue: string } | { files: Map<unknown, CopiedFile[]> }> {
    const out = new Map<unknown, CopiedFile[]>()
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024)
    let n = 0
    for (const [id, list] of files) {
      const copied: CopiedFile[] = []
      let total = 0
      for (const f of list) {
        const copy = join(this.dir, String(n++))
        const open: number[] = []
        try {
          // the handle decides, not the look before: no link followed anywhere, a plain file with one name
          const src = openLooked(f.from, () => openResolvedNoFollow(f.from, constants.O_NONBLOCK))
          open.push(src.fd)
          if (!src.oneName) return { issue: cantCome(f.name) }
          if (total + fstatSync(src.fd).size > HANDOVER_FILES_BYTES) return { issue: TOO_BIG }
          const to = openResolvedNoFollow(copy, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL)
          open.push(to)
          for (;;) {
            stop()
            const { bytesRead } = await readP(src.fd, buf, 0, buf.length, null)
            if (bytesRead === 0) break
            total += bytesRead
            if (total > HANDOVER_FILES_BYTES) return { issue: TOO_BIG }
            for (let off = 0; off < bytesRead; ) off += (await writeP(to, buf, off, bytesRead - off, null)).bytesWritten
          }
          await fsyncP(to)
          copied.push({ ...f, copy })
        } catch (e) {
          if (isStopping(e)) throw e
          const code = (e as NodeJS.ErrnoException).code
          return { issue: code === 'ENOSPC' || code === 'EDQUOT' ? NO_ROOM() : cantCome(f.name) }
        } finally {
          for (const fd of open) closeSync(fd)
        }
      }
      out.set(id, copied)
    }
    return { files: out }
  }

  /** Takes the folder away. What was moved into a project stays there. */
  clear(): void {
    rmSync(this.dir, { recursive: true, force: true })
    inUse.delete(this.dir)
  }
}

/** Creates `name` in `folder`, empty, or the first free "name (2)". An instruction file never keeps its name: it would be the project's own then. */
function createFree(folder: string, name: string): string | null {
  for (let n = isInstructions(name) ? 2 : 1; n <= FILES_PUT_CLASH_MAX; n++) {
    const free = clashName(name, n)
    try {
      closeSync(openResolvedNoFollow(join(folder, free), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL))
      return free
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  return null
}

/** Moves the copy over the empty file made for it. Another disk under the home folder is rare: there it is copied once more, in one go. */
function moveOver(copy: string, path: string): void {
  try {
    renameSync(copy, path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    copyFileSync(copy, path)
  }
}

/** Puts the copies into `folder` (a real path). Each file made is added to `made` at once, for the caller's undo. `list`: the note's last part. */
export function placeComing(
  folder: string,
  files: readonly CopiedFile[],
  made: string[],
): { issue: string } | { list: string } {
  const lines: string[] = []
  for (const f of files) {
    try {
      const name = createFree(folder, f.name)
      if (name === null) return { issue: cantCome(f.name) }
      const path = join(folder, name)
      made.push(path)
      moveOver(f.copy, path)
      lines.push(`- \`${name}\` (was \`${f.was}\`)`)
    } catch {
      return { issue: cantCome(f.name) }
    }
  }
  if (lines.length === 0) return { list: '' }
  return { list: `\n## Files that came along\n\nCopies, in this folder:\n\n${lines.join('\n')}\n` }
}
