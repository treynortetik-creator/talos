// The folder copy of an undo point, made here instead of by `cp -a` (#2111).
//
// A sandboxed turn may hard-link a file it cannot read into its folder (`ln ~/.ssh/key ./x`). The bridge is not sandboxed,
// so a copy that reads such a file writes its bytes into the undo store, where the turn can read them. `cp -a` opens files
// by path and the turn can swap a name between the check and the open, so this copier never opens a file by trusting a
// path: each regular file is opened without following a link (O_NOFOLLOW, and on macOS O_NOFOLLOW_ANY), and the OPEN
// descriptor is checked before one byte is read from it: a regular file, the same device and inode the walk saw, and (where
// the kernel can say) really inside the folder. It must also have had one name both at a look made right before the open and
// on the descriptor, with no change in between (isSameOneNameFile in ../safe-open.ts): the descriptor's count alone reads 1
// once a linked name has been removed again (#2118). A file that fails is left out and named; its bytes are never read, so
// they are never written anywhere.
//
// On macOS a file that passed those checks is cloned from the OPEN descriptor (fclonefileat, through bun:ffi): the clone is of the
// very inode that was checked, shares its blocks (a point costs next to no disk), and is by path nothing. The clone carries the
// checked file's own extended attributes; it carries no ACL (fclonefileat with no flags gave none on APFS, Cyclops 12-21) and any
// that came would be removed, since a deny-delete entry would pin the copy (unlockTree). Anywhere a clone is refused (another volume, a file system with no clones, no ffi) the
// first refusal turns clones off for the rest of that snapshot and the bytes are copied from the descriptor, as below. Linux has no
// clone here: ioctl is variadic, which bun:ffi cannot call right on arm64 (the reason #2107 dropped fcntl), so it copies bytes.
//
// Kept from `cp -a`: file bytes, permission bits (the lower 12 bits except setuid/setgid/sticky, which a copy never gets),
// modification times, folders (with their modes, set after their files are in), and links as links. Not kept (a byte copy; a clone keeps
// extended attributes, never ACLs): extended attributes, owner and group, access control lists, and fifos, sockets and devices (restore reads none of these; it puts
// back file bytes, file modes, links and folder modes). Hard links inside the folder are not kept either: a file with a second
// name is left out (see above), so there is nothing to link.

import { execFile } from 'node:child_process'
import { type BigIntStats, constants as C, readlinkSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, symlink, utimes } from 'node:fs/promises'
import { flag } from '../config.ts'
import { isSameOneNameFile } from '../safe-open.ts'

/** The copy cannot go on: too large (grew while copied), or the store cannot keep this folder's names apart. */
export class CopyStop extends Error {
  constructor(
    readonly kind: 'too_large' | 'names_differ',
    message: string,
  ) {
    super(message)
  }
}

export type CopyOpts = {
  signal?: AbortSignal
  limits: { bytes: number; files: number }
  /** A name at the top of the folder the copy never keeps (a restore's probe file). */
  leftOutTop: (name: string) => boolean
  /** A name at any depth the copy never keeps (a restore's temp file). */
  isTmp: (name: string) => boolean
  /** Tests: the platform (default the real one). */
  platform?: NodeJS.Platform
  /** Tests: where a descriptor points as bytes, or undefined when it cannot be asked (default: Linux /proc). */
  fdPath?: (fd: number) => Buffer | undefined
  /** Tests: clones the file open as `fd` to the new name `dest` (throws an error with a `code`: EEXIST, or one that turns clones off). Default: macOS fclonefileat; elsewhere none. */
  clone?: (fd: number, dest: Buffer) => void
  /** Tests: the CPU (default the real one). Clones are used on Apple silicon only: the call has never run on an Intel Mac. */
  arch?: string
  /** Where TALOS_APP_UNDO_NO_CLONE=1 turns clones off (default the process's environment). */
  env?: Record<string, string | undefined>
  /** Tests: loads the macOS clone call (default: fclonefileat through bun:ffi). Called once per process, on the first copy point. */
  cloneLoader?: () => Fclone | null
  /** Tests: runs after a file was looked at and before it is opened. */
  beforeOpen?: (path: Buffer) => void | Promise<void>
  /** Tests: stands in for the open of a file to copy, so a test can act just before and just after it. */
  openSrc?: typeof open
  /** Tests: makes the copy removable after clones (default: macOS unlockTree; none with a `clone` seam). */
  unlock?: (dir: Buffer) => Promise<void>
}

export type CopyResult = {
  /** Regular files left out (a second name, or one that did not pass the checks), by path from the folder, as bytes. */
  left: Buffer[]
  /** Every name left out, files and fifos/sockets/devices: the copy holds exactly the folder's other names. */
  omitted: Buffer[]
}

/** How many files were cloned, tried for a clone, and copied by bytes since the process began (tests read it; a counter, never a limit). */
export const cloneStats = { tried: 0, cloned: 0, copied: 0 }

const SLASH = Buffer.from('/')
const join = (a: Buffer, b: Buffer) => (!b.length ? a : !a.length ? b : Buffer.concat([a, SLASH, b]))
const PARALLEL = 24
const CHUNK = 256 * 1024

/** Linux: where the descriptor really points, from the kernel. */
function procPath(fd: number): Buffer | undefined {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`, { encoding: 'buffer' }) as Buffer
  } catch {
    return undefined
  }
}

const DARWIN_ERRNO: Record<number, string> = {
  17: 'EEXIST',
  18: 'EXDEV',
  22: 'EINVAL',
  45: 'ENOTSUP',
  78: 'ENOSYS',
  102: 'EOPNOTSUPP',
}
export type Fclone = (fd: number, dest: Buffer) => void
let darwinClone: Fclone | null | undefined

/** A refusal that says only this file or folder cannot be cloned (another volume, a file system with no clones): clones stay on for the next snapshot. Any other failure of the call, with or without an errno, turns them off for the process. */
const CLONE_REFUSED_HERE = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])
/** Per loader (the real one, or a test's): what it gave, loaded once and on first use, and whether clones are off for the process. */
const loaded = new WeakMap<() => Fclone | null, Fclone | null>()
const offForProcess = new WeakSet<() => Fclone | null>()

/** The clone call for a copy point, or undefined: never throws. A loader that throws or gives null means no clones for the process. */
function cloneFor(loader: () => Fclone | null): Fclone | undefined {
  if (offForProcess.has(loader)) return undefined
  if (!loaded.has(loader)) {
    let fn: Fclone | null = null
    try {
      fn = loader()
    } catch {
      fn = null
    }
    loaded.set(loader, fn)
  }
  return loaded.get(loader) ?? undefined
}

/** macOS: libc's fclonefileat(srcfd, AT_FDCWD, absolute path, 0) through bun:ffi (not variadic, so the call is right on arm64 and x86_64), or null when it cannot be loaded. */
function loadDarwinClone(): Fclone | null {
  if (darwinClone !== undefined) return darwinClone
  try {
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    const lib = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
      fclonefileat: {
        args: [ffi.FFIType.i32, ffi.FFIType.i32, ffi.FFIType.ptr, ffi.FFIType.u32],
        returns: ffi.FFIType.i32,
      },
      __error: { args: [], returns: ffi.FFIType.ptr },
    })
    darwinClone = (fd, dest) => {
      const name = Buffer.concat([dest, Buffer.alloc(1)])
      if ((lib.symbols.fclonefileat(fd, -2, ffi.ptr(name), 0) as number) === 0) return
      const e = ffi.read.i32(lib.symbols.__error() as never) // errno, read at once on the same thread
      throw Object.assign(new Error(`fclonefileat failed (${e})`), { code: DARWIN_ERRNO[e] ?? 'EFAULT' })
    }
  } catch {
    darwinClone = null
  }
  return darwinClone
}

const run = (cmd: string, args: string[]) =>
  new Promise<void>((res, rej) => execFile(cmd, args, { encoding: 'buffer' }, (e) => (e ? rej(e) : res())))

/**
 * macOS: makes everything under `dir` (a copy of ours in the undo store) removable again. A clone keeps its file's user flags
 * (uchg, uappnd) and ACL, and a "deny delete" entry or a locked file would block the copy's own deletion for good. -R does not
 * follow links (BSD's default -P). Used after a copy with clones, whether it finished or failed, and before a failed removal is
 * tried again.
 */
export async function unlockTree(dir: Buffer | string): Promise<void> {
  const d = typeof dir === 'string' ? dir : dir.toString('utf8')
  await run('/usr/bin/chflags', ['-R', 'nouchg,nouappnd', d])
  await run('/bin/chmod', ['-R', '-N', d])
}

/** Copies the folder `root` (a real path) into `dest`, a folder that does not exist yet. Throws on any failure: the caller discards `dest`. */
export async function copyFolder(root: string, dest: string, o: CopyOpts): Promise<CopyResult> {
  const platform = o.platform ?? process.platform
  const rootB = Buffer.from(root)
  const destB = Buffer.from(dest)
  const rootPrefix = Buffer.concat([rootB, SLASH])
  const where = o.fdPath ?? (platform === 'linux' ? procPath : undefined)
  // never-follow flags: O_NOFOLLOW stops a link as the last name, O_NOFOLLOW_ANY (macOS) a link anywhere in the path
  const anyFlag = platform === 'darwin' ? ((C as Record<string, number>).O_NOFOLLOW_ANY ?? 0x20000000) : 0
  // macOS refuses O_NOFOLLOW together with O_NOFOLLOW_ANY (EINVAL); the latter already covers the last name too
  const flags = C.O_RDONLY | (anyFlag ? anyFlag : C.O_NOFOLLOW) | C.O_NONBLOCK
  const loader = o.cloneLoader ?? loadDarwinClone
  // clones only on Apple silicon (an Intel Mac takes the byte copy: the call never ran there, and a crash in it would end the bridge),
  // and never with TALOS_APP_UNDO_NO_CLONE=1
  const clonesAllowed =
    platform === 'darwin' &&
    (o.arch ?? process.arch) === 'arm64' &&
    !flag('TALOS_APP_UNDO_NO_CLONE', [o.env ?? process.env])
  const cloneFn = o.clone ?? (clonesAllowed ? cloneFor(loader) : undefined)
  let cloning = !!cloneFn // the first refusal (not a name clash) turns it off for the rest of this snapshot
  const cloned: { out: Buffer; rel: Buffer; mode: number; atime: Date; mtime: Date }[] = []
  const check = () => {
    if (o.signal?.aborted) throw new Error('stopped')
  }

  const dirs: { rel: Buffer; mode: number; atime: Date; mtime: Date }[] = []
  const files: { rel: Buffer; dev: bigint; ino: bigint }[] = []
  const links: Buffer[] = []
  const left: Buffer[] = []
  const omitted: Buffer[] = []
  let seen = 0

  const top = await lstat(rootB, { bigint: true })
  await mkdir(destB, { mode: 0o700 })
  // the copy's own folder as a real path, found once: the store may be reached through a link (/var on macOS, a home or ~/.config a
  // dotfile manager links), and the clone fix-up below opens with the never-follow flags, which refuse a link anywhere in the path
  const destReal = (await realpath(destB, { encoding: 'buffer' })) as Buffer
  const walk = async (rel: Buffer) => {
    for (const raw of await readdir(join(rootB, rel), { encoding: 'buffer' })) {
      check()
      const name = Buffer.from(raw)
      const text = name.toString('utf8')
      if ((!rel.length && o.leftOutTop(text)) || o.isTmp(text)) continue
      const p = join(rel, name)
      const st = await lstat(join(rootB, p), { bigint: true }).catch(() => undefined)
      if (!st) {
        // gone since the folder was read: not in the copy, so it is named as left out
        left.push(p)
        omitted.push(p)
        continue
      }
      if (++seen > o.limits.files) throw new CopyStop('too_large', 'the folder grew past the limit while it was copied')
      if (st.isDirectory()) {
        await mkdir(join(destB, p), { mode: 0o700 })
        dirs.push({
          rel: p,
          mode: Number(st.mode) & 0o7777,
          atime: new Date(Number(st.atimeMs)),
          mtime: new Date(Number(st.mtimeMs)),
        })
        await walk(p)
      } else if (st.isSymbolicLink()) links.push(p)
      else if (st.isFile()) files.push({ rel: p, dev: st.dev, ino: st.ino })
      else omitted.push(p) // a fifo, socket or device: nothing a restore reads, and nothing a copy may open
    }
  }
  await walk(Buffer.alloc(0))

  let bytes = 0
  const one = async (f: { rel: Buffer; dev: bigint; ino: bigint }) => {
    check() // a stop lands before the next file, clones too (Cyclops 12-21)
    const src = join(rootB, f.rel)
    await o.beforeOpen?.(src)
    const out = join(destB, f.rel)
    const leave = () => {
      left.push(f.rel)
      omitted.push(f.rel)
    }
    // a file that changed between the look and the open is looked at again, three times in all
    let opened: { sfd: Awaited<ReturnType<typeof open>>; fst: BigIntStats } | undefined
    for (let attempt = 0; attempt < 3 && !opened; attempt++) {
      check()
      const look = await lstat(src, { bigint: true }).catch(() => undefined)
      if (!look) return leave() // gone since the walk: still not in the copy, so it is named (#2182)
      if (look.nlink !== 1n) return leave()
      let h: Awaited<ReturnType<typeof open>>
      try {
        h = await (o.openSrc ?? open)(src, flags)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
        return leave() // a link swapped in (ELOOP), no permission, EINVAL for the flag: refused, never retried by name
      }
      let keep = false
      try {
        const fst = await h.stat({ bigint: true })
        if (!fst.isFile() || fst.nlink !== 1n) return leave()
        keep = fst.dev === f.dev && fst.ino === f.ino && isSameOneNameFile(look, fst)
        if (keep) opened = { sfd: h, fst }
      } finally {
        if (!keep) await h.close()
      }
    }
    if (!opened) return leave()
    const { sfd, fst } = opened
    try {
      if (where) {
        const at = where(sfd.fd)
        if (!at || !at.subarray(0, rootPrefix.length).equals(rootPrefix)) return leave()
      }
      if (cloning && cloneFn) {
        cloneStats.tried++
        try {
          cloneFn(sfd.fd, out)
          cloneStats.cloned++
          bytes += Number(fst.size)
          if (bytes > o.limits.bytes)
            throw new CopyStop('too_large', 'the folder grew past the limit while it was copied')
          cloned.push({
            out,
            rel: f.rel,
            mode: Number(fst.mode) & 0o777,
            atime: new Date(Number(fst.atimeMs)),
            mtime: new Date(Number(fst.mtimeMs)),
          })
          return
        } catch (e) {
          if (e instanceof CopyStop) throw e
          // a clone is atomic: a refused one leaves no file behind, so nothing is removed here (a name that exists is not ours to remove)
          const code = (e as NodeJS.ErrnoException).code
          if (code === 'EEXIST') throw new CopyStop('names_differ', 'the store keeps one of two names')
          cloning = false
          // a failure that is not a plain refusal (a wrong errno, a throw from ffi itself) may be the call misbehaving: never again in this process
          if (!o.clone && !CLONE_REFUSED_HERE.has(code ?? '')) offForProcess.add(loader)
        }
      }
      cloneStats.copied++
      let dfd: Awaited<ReturnType<typeof open>>
      try {
        dfd = await open(out, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST')
          throw new CopyStop('names_differ', 'the store keeps one of two names')
        throw e
      }
      try {
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(Number(fst.size), 1)))
        for (;;) {
          check()
          const { bytesRead } = await sfd.read(buf, 0, buf.length, null)
          if (bytesRead === 0) break
          bytes += bytesRead
          if (bytes > o.limits.bytes)
            throw new CopyStop('too_large', 'the folder grew past the limit while it was copied')
          let at = 0
          while (at < bytesRead) at += (await dfd.write(buf, at, bytesRead - at, null)).bytesWritten
        }
        // written to while it was read: the copy may hold a mix, so the file counts as not saved
        if ((await sfd.stat({ bigint: true })).ctimeNs !== fst.ctimeNs) left.push(f.rel)
        await dfd.chmod(Number(fst.mode) & 0o777)
        await dfd.utimes(new Date(Number(fst.atimeMs)), new Date(Number(fst.mtimeMs)))
      } finally {
        await dfd.close()
      }
    } finally {
      await sfd.close()
    }
  }
  // a copy with clones is made removable again however it ends (a locked or deny-delete clone would block its own discard)
  const unlock = o.unlock ?? (!o.clone && platform === 'darwin' ? (d: Buffer) => unlockTree(d) : undefined)
  let unlocked = false
  const unlockOnce = async () => {
    if (unlocked || !unlock || !cloned.length) return
    unlocked = true
    await unlock(destB)
  }
  try {
    let next = 0
    let failed: { e: unknown } | undefined
    // every worker stops at the first failure and all are waited for, so no clone lands after the unlock below
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        try {
          while (!failed && next < files.length) await one(files[next++] as (typeof files)[number])
        } catch (e) {
          failed ??= { e }
        }
      }),
    )
    if (failed) throw failed.e

    // clones: their flags first (an immutable one refuses chmod), then the modes and times a byte copy sets; no link is in the copy yet
    if (cloned.length) {
      await unlockOnce()
      for (const c of cloned) {
        check()
        // through a descriptor opened without following links, as the byte copy sets its own (never chmod by path)
        // by the copy's real path with the never-follow flags (O_NOFOLLOW_ANY on macOS): nothing from the store's folder down is a link
        const real = join(destReal, c.rel)
        const fh = await open(real, flags).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'EACCES') throw e
          return undefined // a clone of a file we may not read (mode 000, 200): by name, once lstat says it is still our file
        })
        if (fh) {
          try {
            await fh.chmod(c.mode)
            await fh.utimes(c.atime, c.mtime)
          } finally {
            await fh.close()
          }
        } else {
          if (!(await lstat(real)).isFile()) throw new CopyStop('names_differ', 'a clone was replaced in the store')
          await chmod(real, c.mode)
          await utimes(real, c.atime, c.mtime)
        }
      }
    }

    for (const p of links) {
      check()
      const target = (await readlink(join(rootB, p), { encoding: 'buffer' }).catch(() => undefined)) as
        | Buffer
        | undefined
      if (!target) continue // gone
      try {
        await symlink(target, join(destB, p))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST')
          throw new CopyStop('names_differ', 'the store keeps one of two names')
        throw e
      }
    }

    // folders get their saved modes last, the deepest first: a read-only folder would have refused its own files
    const depth = (b: Buffer) => b.filter((c) => c === 0x2f).length
    for (const d of dirs.sort((a, b) => depth(b.rel) - depth(a.rel))) {
      await chmod(join(destB, d.rel), d.mode)
      await utimes(join(destB, d.rel), d.atime, d.mtime)
    }
    await chmod(destB, Number(top.mode) & 0o7777)
    return { left, omitted }
  } catch (e) {
    await unlockOnce().catch(() => undefined)
    throw e
  }
}
