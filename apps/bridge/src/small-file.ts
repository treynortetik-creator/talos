// Reading a small file another process writes (a request, a dialog answer, a proof file): shared by the supervisor and the worker lifecycle.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'

/** A small regular file the other side writes: one open that refuses a link, then fstat; a link, a pipe or a big file is never read. */
export function readSmallFile(
  path: string,
  maxBytes: number,
): { kind: 'absent' | 'invalid' } | { kind: 'data'; text: string } {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (e) {
    return { kind: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid' }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > maxBytes) return { kind: 'invalid' }
    const buf = Buffer.alloc(maxBytes + 1)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n > maxBytes) return { kind: 'invalid' }
    return { kind: 'data', text: buf.subarray(0, n).toString('utf8') }
  } catch {
    return { kind: 'invalid' }
  } finally {
    closeSync(fd)
  }
}
