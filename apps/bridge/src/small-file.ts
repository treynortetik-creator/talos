// Reading a small file another process writes (a request, a dialog answer, a proof file): shared by the supervisor and the worker lifecycle.
import { smallText } from './fsutil.ts'

/** A small regular file the other side writes: one open that refuses a link, then fstat; a link, a pipe or a big file is never read. */
export function readSmallFile(
  path: string,
  maxBytes: number,
): { kind: 'absent' | 'invalid' } | { kind: 'data'; text: string } {
  try {
    const text = smallText(path, maxBytes, true)
    return text === null ? { kind: 'invalid' } : { kind: 'data', text }
  } catch (e) {
    return { kind: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid' }
  }
}
