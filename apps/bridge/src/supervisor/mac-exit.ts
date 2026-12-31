// Darwin's EVFILT_PROC binds to the live process, even if its pid is later reused. NOTE_EXITSTATUS gives the wait status
// to a process allowed to signal it. No signal is sent. Never infer a crash from a missing process or a failed watch.
import { closeSync } from 'node:fs'

function load() {
  const { dlopen, FFIType: t } = require('bun:ffi') as typeof import('bun:ffi')
  return dlopen('/usr/lib/libSystem.B.dylib', {
    kqueue: { args: [], returns: t.i32 },
    kevent64: { args: [t.i32, t.ptr, t.i32, t.ptr, t.i32, t.u32, t.ptr], returns: t.i32 },
  })
}
let system: ReturnType<typeof load> | undefined

export function watchMacExit(pid: number) {
  const { ptr } = require('bun:ffi') as typeof import('bun:ffi')
  system ??= load()
  const { kqueue, kevent64 } = system.symbols
  const event = Buffer.alloc(48) // sys/event.h: kevent64_s, same layout on both Macs
  event.writeBigUInt64LE(BigInt(pid))
  event.writeInt16LE(-5, 8) // EVFILT_PROC
  event.writeUInt16LE(1, 10) // EV_ADD
  event.writeUInt32LE(0x84000000, 12) // NOTE_EXIT | NOTE_EXITSTATUS
  const fd = kqueue()
  if (fd < 0) return null
  if (kevent64(fd, ptr(event), 1, null, 0, 1, null) !== 0) {
    closeSync(fd)
    return null
  }
  return {
    close: () => closeSync(fd),
    /** KEVENT_FLAG_IMMEDIATE: the supervisor's tick never waits. Try an interrupted poll again next tick. */
    poll(): number | null {
      const n = kevent64(fd, null, 0, ptr(event), 1, 1, null)
      if (n <= 0) return null
      if (event.readUInt16LE(10) & 0x4000 || !(event.readUInt32LE(12) & 0x04000000)) return 0
      return event.readUInt32LE(16)
    },
  }
}
