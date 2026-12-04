// Where an OPEN file descriptor really is, and renaming inside a directory that is held open. A path can be steered after it was checked (a
// folder above a file swapped for a link), so safe-settings.ts checks the descriptor it got, not the name it asked for:
//   Linux  readlink /proc/self/fd/N (and /proc/self/fd/<dir>/name to name a file inside an open directory)
//   macOS  `lsof -a -p <pid> -d N -Fn` with LC_ALL=C (fcntl(F_GETPATH) is variadic, which bun:ffi cannot call right on Apple's arm64), and
//          libc's non-variadic renameat(dirfd, from, dirfd, to) through bun:ffi
// Paths are compared as BYTES: lsof prints a byte of a name as \xNN (and \\, \t, \n, \r, \b, \f), and realpath keeps the name as the disk spells it,
// so a non-ASCII folder (NFC or NFD) is the same bytes on both sides. When the path cannot be had the answer is undefined, and the caller refuses:
// nothing is written on a guess.
import { spawnSync } from 'node:child_process'
import { existsSync, readlinkSync, renameSync } from 'node:fs'

/** Test-only seams: take the macOS routes on Linux too; make the Nth (1-based) path lookup after `calls` was reset fail, or all of them. */
export const fdPathSeams: {
  forceLsof: boolean
  forceRenameat: boolean
  failNth: number
  failAll: boolean
  calls: number
  /** a test's stand-in for the real answer (what macOS lsof gives for a file with two names) */
  fake?: (fd: number) => string | undefined
} = { forceLsof: false, forceRenameat: false, failNth: 0, failAll: false, calls: 0 }

const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof']
/** Where lsof is on this computer (the forced test route needs it too), or undefined. */
export const lsofPath = (): string | undefined => LSOF.find((p) => existsSync(p))

/** The environment lsof runs in: the C locale, so it prints a path's non-printable bytes as \\xNN (escapes this file decodes), not as locale text. */
export const lsofEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C' })

/** The bytes of the real path of an open descriptor, or undefined when it cannot be had. */
export function fdRealPathBytes(fd: number): Buffer | undefined {
  fdPathSeams.calls++
  if (fdPathSeams.fake) {
    const f = fdPathSeams.fake(fd)
    return f === undefined ? undefined : Buffer.from(f, 'utf8')
  }
  if (fdPathSeams.failAll || (fdPathSeams.failNth && fdPathSeams.calls === fdPathSeams.failNth)) return undefined
  if (process.platform === 'linux' && !fdPathSeams.forceLsof) {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`, { encoding: 'buffer' })
    } catch {
      return undefined
    }
  }
  const lsof = lsofPath()
  if (!lsof) return undefined
  const r = spawnSync(lsof, ['-nP', '-a', '-p', String(process.pid), '-d', String(fd), '-Fn'], {
    encoding: 'buffer',
    timeout: 10_000,
    env: lsofEnv(),
  })
  if (r.error || r.status !== 0) return undefined
  return fdPathFromLsof(r.stdout.toString('latin1'))
}

/** The real path of an open descriptor as text (UTF-8 of the bytes), or undefined. For messages and the roots check. */
export function fdRealPath(fd: number): string | undefined {
  return fdRealPathBytes(fd)?.toString('utf8')
}

/** Where the descriptor is, and whether that is exactly `expected`, compared as bytes. */
export function fdPathIs(fd: number, expected: string): { actual: string | undefined; same: boolean } {
  const bytes = fdRealPathBytes(fd)
  return {
    actual: bytes?.toString('utf8'),
    same: !!bytes && Buffer.compare(bytes, Buffer.from(expected, 'utf8')) === 0,
  }
}

/**
 * The path in lsof's -Fn output (its `n` line, read as latin1 so each byte stays one character), decoded back to bytes: \xNN is a byte, and
 * \\ \t \n \r \b \f are what they say. A `^` is kept as it is: a path that really holds a caret then matches. A control byte that lsof prints as
 * ^X (not as an escape) gives a path that does not match the real bytes, so the caller refuses it: a refusal, never a wrong open.
 */
export function fdPathFromLsof(out: string): Buffer | undefined {
  const line = out.split('\n').find((l) => l.startsWith('n'))
  if (line === undefined) return undefined
  const s = line.slice(1)
  const bytes: number[] = []
  const simple: Record<string, number> = { '\\': 0x5c, t: 0x09, n: 0x0a, r: 0x0d, b: 0x08, f: 0x0c }
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (c === '\\' && i + 1 < s.length) {
      const next = s[i + 1] as string
      if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 2, i + 4))) {
        bytes.push(Number.parseInt(s.slice(i + 2, i + 4), 16))
        i += 3
        continue
      }
      if (next in simple) {
        bytes.push(simple[next] as number)
        i += 1
        continue
      }
    }
    bytes.push(s.charCodeAt(i) & 0xff)
  }
  return Buffer.from(bytes)
}

type Renameat = (fromDir: number, from: unknown, toDir: number, to: unknown) => number
let renameatFn: Renameat | null | undefined
function loadRenameat(): { call: Renameat; ptr: (b: Buffer) => unknown } | null {
  try {
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    if (renameatFn === undefined) {
      const lib = ffi.dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {
        renameat: {
          args: [ffi.FFIType.i32, ffi.FFIType.ptr, ffi.FFIType.i32, ffi.FFIType.ptr],
          returns: ffi.FFIType.i32,
        },
      })
      renameatFn = (a, b, c, d) => lib.symbols.renameat(a, b as never, c, d as never) as number
    }
    return renameatFn ? { call: renameatFn, ptr: (b) => ffi.ptr(b) } : null
  } catch {
    renameatFn = null
    return null
  }
}

/** Renames `from` to `to`, both names inside the directory held open as `dirFd`: never through a path that could be steered. Throws when it cannot. */
export function renameInDir(dirFd: number, from: string, to: string): void {
  if (process.platform === 'linux' && !fdPathSeams.forceRenameat) {
    renameSync(`/proc/self/fd/${dirFd}/${from}`, `/proc/self/fd/${dirFd}/${to}`)
    return
  }
  const f = loadRenameat()
  if (!f) throw new Error('cannot rename inside the open folder on this computer, so nothing was written')
  const a = Buffer.from(`${from}\0`)
  const b = Buffer.from(`${to}\0`)
  if (f.call(dirFd, f.ptr(a), dirFd, f.ptr(b)) !== 0) throw new Error(`could not rename ${from} to ${to}`)
}
