// The pid of the process at the other end of a connected unix socket, as the KERNEL reports it (macOS LOCAL_PEERPID, Linux SO_PEERCRED),
// never a number the caller wrote in its own request. Bun's node:net does not expose it, so it is read with getsockopt on the socket's
// file descriptor through bun:ffi. Any failure (no descriptor, no ffi, another platform, an error code) is `undefined`: the caller then
// proves nothing, which is the safe side. Used for one thing: proving a request comes from below the main session's Claude Code
// (permission/always-tools.ts peerIsMainSession).
import type { Socket } from 'node:net'

type GetSockOpt = (fd: number, level: number, name: number, value: Uint8Array, len: Uint32Array) => number
let cached: GetSockOpt | null | undefined

function getsockopt(): GetSockOpt | null {
  if (cached !== undefined) return cached
  try {
    // loaded only when needed and only under Bun: a runtime without bun:ffi reads as "cannot say"
    const ffi = require('bun:ffi') as typeof import('bun:ffi')
    const lib = ffi.dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      getsockopt: {
        args: [ffi.FFIType.i32, ffi.FFIType.i32, ffi.FFIType.i32, ffi.FFIType.ptr, ffi.FFIType.ptr],
        returns: ffi.FFIType.i32,
      },
    })
    cached = (fd, level, name, value, len) =>
      lib.symbols.getsockopt(fd, level, name, ffi.ptr(value), ffi.ptr(len)) as number
  } catch {
    cached = null
  }
  return cached
}

/** The peer's pid, or undefined when it cannot be read. */
export function peerPidOf(sock: Socket): number | undefined {
  const fd = (sock as unknown as { _handle?: { fd?: unknown } })._handle?.fd
  if (typeof fd !== 'number' || fd < 0) return undefined
  const call = getsockopt()
  if (!call) return undefined
  try {
    const out = new Int32Array(3)
    // macOS: level SOL_LOCAL (0), LOCAL_PEERPID (2) answers one int. Linux: SOL_SOCKET (1), SO_PEERCRED (17) answers {pid, uid, gid}.
    const mac = process.platform === 'darwin'
    const len = new Uint32Array([mac ? 4 : 12])
    const r = call(fd, mac ? 0 : 1, mac ? 2 : 17, new Uint8Array(out.buffer), len)
    const pid = out[0]
    return r === 0 && typeof pid === 'number' && Number.isInteger(pid) && pid > 1 ? pid : undefined
  } catch {
    return undefined
  }
}

/** `{ peer_pid }` for a hook request, or nothing when the peer cannot be read. */
export const peerPidField = (sock: Socket): { peer_pid?: number } => {
  const pid = peerPidOf(sock)
  return pid === undefined ? {} : { peer_pid: pid }
}
