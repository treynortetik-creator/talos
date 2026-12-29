// Only reached after the pinned device signature and replay checks in inbound-reads.
// Parts live on the Mac until the final signed digest matches the entire document.
import { createHash } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  EDIT_CHUNK,
  EDIT_MAX,
  EDIT_REFUSED,
  editableDocument,
  editableLineEndings,
  FILES_PUT_REFUSED_NAMES,
  type FrameOf,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { isSameOneNameFile, openLooked, openResolvedNoFollow } from '../safe-open.ts'
import { replaceInDir } from '../safe-settings.ts'
import { ReadError } from '../v2-seams.ts'

type Edit = Extract<FrameOf<'files.put'>, { edit_id: string }>
type PartialEdit = { key: string; bytes: Buffer; until: number }
const pending = new WeakMap<BridgeContext, Map<string, PartialEdit>>()
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const refuse = (): never => {
  throw new ReadError('bad_frame', EDIT_REFUSED)
}
const conflict = (): never => {
  throw new ReadError('stale', 'Your agent changed this file while you were editing.')
}

function assemble(ctx: BridgeContext, f: Edit) {
  const parts = pending.get(ctx) ?? new Map<string, PartialEdit>()
  pending.set(ctx, parts)
  const now = ctx.clock.now()
  for (const [id, p] of parts) if (p.until <= now) parts.delete(id)
  const key = JSON.stringify([f.edit_id, f.target, f.base_sha, f.sha])
  const prev = parts.get(f.device_id)
  const chunk = Buffer.from(f.data, 'base64url')
  if (
    chunk.toString('base64url') !== f.data ||
    (!f.last && chunk.length !== EDIT_CHUNK) ||
    f.offset + chunk.length > EDIT_MAX
  )
    return refuse()
  if (f.offset && (prev?.key !== key || prev.bytes.length !== f.offset)) return refuse()
  const bytes = prev && f.offset ? Buffer.concat([prev.bytes, chunk]) : chunk
  parts.delete(f.device_id)
  if (!f.last) {
    if (parts.size >= 4) return refuse()
    parts.set(f.device_id, { key, bytes, until: now + 60_000 })
  } else if (hash(bytes) !== f.sha) return refuse()
  return bytes
}

const isText = (b: Buffer) => !b.includes(0) && Buffer.from(b.toString('utf8')).equals(b)

/** Copy metadata through the checked handles. The modification time belongs to the new text. */
function keepDetails(source: number, dest: number, seen: BigIntStats) {
  const tmp = fstatSync(dest, { bigint: true })
  if (tmp.uid !== seen.uid || tmp.gid !== seen.gid) fchownSync(dest, Number(seen.uid), Number(seen.gid))
  fchmodSync(dest, Number(seen.mode & 0o777n))
  if (process.platform !== 'darwin') return
  const { dlopen, FFIType: t, ptr } = require('bun:ffi') as typeof import('bun:ffi')
  const lib = dlopen('/usr/lib/libSystem.B.dylib', {
    fcopyfile: { args: [t.i32, t.i32, t.ptr, t.u32], returns: t.i32 },
    fsetattrlist: { args: [t.i32, t.ptr, t.ptr, t.u64, t.u64], returns: t.i32 },
  })
  try {
    const COPYFILE_ACL = 1
    const COPYFILE_XATTR = 4
    // attrlist: five attribute groups, only ATTR_CMN_CRTIME set. Its value is a timespec.
    const attrs = new Uint32Array([5, 0x200, 0, 0, 0, 0])
    const ns = seen.birthtimeNs
    const birth = new BigInt64Array([ns / 1_000_000_000n, ns % 1_000_000_000n])
    if (
      lib.symbols.fsetattrlist(dest, ptr(attrs), ptr(birth), 16n, 0n) !== 0 ||
      lib.symbols.fcopyfile(source, dest, null, COPYFILE_ACL | COPYFILE_XATTR) !== 0
    )
      refuse()
  } finally {
    lib.close()
  }
}

const historyDir = (home: string) => join(realpathSync(home), 'document-history')

/** Include the single hash-named copy made by earlier builds. Ignore unrelated names and links. */
export function pruneDocumentHistory(home: string, now: number, only?: string) {
  const dir = historyDir(home)
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || realpathSync(dir) !== dir) return
  const versions = new Map<string, { name: string; time: number }[]>()
  for (const name of readdirSync(dir)) {
    if (only && !name.startsWith(only)) continue
    const match = /^([a-f0-9]{64})(?:-(\d+)-[0-9A-HJKMNP-TV-Z]{26})?$/.exec(name)
    if (!match?.[1]) continue
    const path = join(dir, name)
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (!st?.isFile()) continue
    const time = match[2] ? Number(match[2]) : st.mtimeMs
    if (now - time >= 90 * 86_400_000) unlinkSync(path)
    else {
      const list = versions.get(match[1]) ?? []
      list.push({ name, time })
      versions.set(match[1], list)
    }
  }
  for (const list of versions.values()) {
    list.sort((a, b) => b.time - a.time || b.name.localeCompare(a.name))
    for (const v of list.slice(20)) unlinkSync(join(dir, v.name))
  }
}

/** No file creation at the destination. Check the open file again immediately before the atomic rename. */
function replaceDocument(home: string, path: string, f: Edit, bytes: Buffer, now: number) {
  if (!editableDocument(path) || bytes.length > EDIT_MAX || !isText(bytes) || !editableLineEndings(bytes.toString()))
    return refuse()
  const dir = dirname(path)
  const { fd, oneName, seen } = openLooked(path, () =>
    openResolvedNoFollow(path, constants.O_NONBLOCK | constants.O_RDWR),
  )
  try {
    if (!oneName || seen.size > BigInt(EDIT_MAX) || (seen.mode & 0o111n) !== 0n) return refuse()
    // Check disk aliases too, on volumes that ignore case or certain characters.
    for (const name of [...FILES_PUT_REFUSED_NAMES, 'settings.json', 'settings.local.json', '.mcp.json']) {
      for (const spelling of [name, name.replace(/^[^.]+/, (stem) => stem.toUpperCase())]) {
        const other = statSync(join(dir, spelling), { bigint: true, throwIfNoEntry: false })
        if (other?.ino === seen.ino && other.dev === seen.dev) return refuse()
      }
    }
    const current = () => {
      const b = Buffer.alloc(Number(seen.size))
      for (let off = 0; off < b.length; ) {
        const n = readSync(fd, b, off, b.length - off, off)
        if (!n) return conflict()
        off += n
      }
      if (!isSameOneNameFile(seen, fstatSync(fd, { bigint: true }))) return conflict()
      return b
    }
    const old = current()
    const stillCurrent = () => {
      if (!current().equals(old)) conflict()
      const atPath = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!atPath || !isSameOneNameFile(seen, atPath)) conflict()
    }
    if (!isText(old)) return refuse()
    if (old.equals(bytes)) {
      stillCurrent()
      return false
    }
    if (!editableLineEndings(old.toString())) return refuse()
    if (hash(old) !== f.base_sha) return conflict()
    const history = historyDir(home)
    mkdirSync(history, { recursive: true, mode: 0o700 })
    if (realpathSync(history) !== history) return refuse()
    const key = hash(path)
    const version = `${key}-${now}-${f.edit_id}`
    replaceInDir(history, version, old, 0o600, [])
    try {
      stillCurrent()
      replaceInDir(dir, basename(path), bytes, 0o600, [], undefined, stillCurrent, (tmp) => keepDetails(fd, tmp, seen))
    } catch (e) {
      unlinkSync(join(history, version))
      throw e
    }
    try {
      pruneDocumentHistory(home, now, key)
    } catch {
      // The rename succeeded. Regular upkeep retries cleanup.
    }
    return true
  } finally {
    closeSync(fd)
  }
}

export const editKey = (thread: string) => `document-edits:${thread}`

export function pendingEdits(store: BridgeContext['store'], key: string): { raw?: string; paths: string[] } {
  try {
    const raw = store.kvGet(key)
    if (raw) {
      const { paths } = JSON.parse(raw)
      if (Array.isArray(paths) && paths.every((p) => typeof p === 'string')) return { raw, paths }
    }
  } catch {
    // A missing or damaged record must never hold a turn.
  }
  return { paths: [] }
}

export async function editDocument(ctx: BridgeContext, f: Edit) {
  const t = f.target
  if (!ctx.files?.available || !editableDocument(t.path)) return refuse()
  const bytes = assemble(ctx, f)
  const receipt = { edit_id: f.edit_id, received: bytes.length }
  if (!f.last) return { ...receipt, saved_sha: null }
  try {
    const note = 'root_id' in t
    const thread = note ? ctx.config.config.default_thread : t.thread_id
    const path = note
      ? ctx.memory?.editPath?.(t.root_id, t.path, bytes.length)
      : await ctx.files.fencedFile(thread, t.path)
    if (!path || ctx.files.refusesDropped(path)) return refuse()
    if (replaceDocument(ctx.paths.home, path, f, bytes, ctx.clock.now())) {
      try {
        const key = editKey(thread)
        const { paths } = pendingEdits(ctx.store, key)
        // A second save of the same path while a turn starts must survive that turn's acknowledgment.
        ctx.store.kvSet(key, JSON.stringify({ id: f.edit_id, paths: [...new Set([...paths, path])] }))
      } catch {
        // The file is saved: only the note for the agent is missing, and that is no "couldn't save".
      }
    }
    return { ...receipt, saved_sha: f.sha }
  } catch (e) {
    if (e instanceof ReadError) throw e
    throw new ReadError('internal', "Your Mac couldn't save that file.")
  }
}
