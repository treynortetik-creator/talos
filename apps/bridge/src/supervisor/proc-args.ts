// A running process's start environment on a Mac, from the kernel's KERN_PROCARGS2 (sysctl CTL_KERN=1, KERN_PROCARGS2=49, pid) for a process of the
// same user: exactly the strings it was started with, never `ps -E` text (a value with spaces is ambiguous there). Called through bun:ffi
// (libSystem's sysctl), the way hub/peer-pid.ts calls getsockopt. Any failure (no ffi, another user, a gone pid, a bad buffer) is null.
//
// The buffer: int32 argc (native order), the executable path, NUL padding, argc argument strings, then the environment strings up to an empty
// string (what follows are the "apple" strings, not environment).

const MAX_ARGC = 65_536

/** The environment held in a PROCARGS2 buffer, or null when the buffer is not whole (cut short, argc that does not fit). */
export function parseProcArgs2Environ(buf: Uint8Array): Record<string, string> | null {
  if (buf.length < 4) return null
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  const argc = b.readInt32LE(0)
  if (argc < 0 || argc > MAX_ARGC) return null
  let pos = 4
  /** the NUL-terminated string at pos, or null when the buffer ends before its NUL */
  const next = (): string | null => {
    const end = b.indexOf(0, pos)
    if (end < 0) return null
    const s = b.toString('utf8', pos, end)
    pos = end + 1
    return s
  }
  if (next() === null) return null // the executable path
  while (pos < b.length && b[pos] === 0) pos++ // padding
  for (let n = 0; n < argc; n++) if (next() === null) return null
  const env: Record<string, string> = {}
  for (;;) {
    if (pos >= b.length) return null // no empty string closed the environment: cut short
    const entry = next()
    if (entry === null) return null
    if (entry === '') return env
    const eq = entry.indexOf('=')
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1)
  }
}

type Sysctl = (name: Int32Array, namelen: number, oldp: Uint8Array | null, oldlen: BigUint64Array) => number
let cached: Sysctl | null | undefined

function sysctl(): Sysctl | null {
  if (cached !== undefined) return cached
  try {
    // loaded only when needed and only under Bun: a runtime without bun:ffi reads as "cannot say"
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    const lib = ffi.dlopen('/usr/lib/libSystem.B.dylib', {
      sysctl: {
        args: [ffi.FFIType.ptr, ffi.FFIType.u32, ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.u64],
        returns: ffi.FFIType.i32,
      },
    })
    cached = (name, namelen, oldp, oldlen) =>
      lib.symbols.sysctl(ffi.ptr(name), namelen, oldp ? ffi.ptr(oldp) : null, ffi.ptr(oldlen), null, 0n) as number
  } catch {
    cached = null
  }
  return cached
}

/** The raw KERN_PROCARGS2 buffer of a process of this user, or null (not a Mac, no ffi, another user, gone). */
export function readProcArgs2(pid: number): Uint8Array | null {
  if (process.platform !== 'darwin' || !Number.isInteger(pid) || pid <= 1) return null
  const call = sysctl()
  if (!call) return null
  try {
    const name = new Int32Array([1, 49, pid])
    // the size can grow between the two calls: ask, then read with room to spare, and say null if it still does not fit
    for (let attempt = 0; attempt < 3; attempt++) {
      const size = new BigUint64Array([0n])
      if (call(name, 3, null, size) !== 0 || size[0] === 0n) return null
      const buf = new Uint8Array(Number(size[0]) + 4096)
      const got = new BigUint64Array([BigInt(buf.length)])
      if (call(name, 3, buf, got) === 0) return buf.subarray(0, Number(got[0]))
    }
    return null
  } catch {
    return null
  }
}
