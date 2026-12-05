// What `talos-app join --link -` reads: the invite is the first line of stdin, so the code is never in argv.
export const STDIN_CAP = 4096
const STDIN_MS = 10_000

/** The read gave up: nothing that ended the first line came within the time limit. */
export class StdinTimeout extends Error {}

/**
 * The first line of `stream`: it returns at the first newline, at end of input, or when 4 KiB have come without one; and it does not
 * wait longer than `ms` for any of them (the app may leave the pipe open).
 */
export function readFirstLine(stream: NodeJS.ReadableStream, ms: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = ''
    let done = false
    const finish = (then: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.pause() // stop reading: an open pipe must not keep the process alive
      then()
    }
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString()
      if (buf.includes('\n') || buf.length > STDIN_CAP) finish(() => resolve(buf))
    }
    const onEnd = () => finish(() => resolve(buf))
    const onError = (e: Error) => finish(() => reject(e))
    const timer = setTimeout(() => finish(() => reject(new StdinTimeout())), ms)
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

/**
 * `--link -`: the invite is the first line of stdin, trimmed; an empty or oversized input is no invite (an empty string). `readAll` and
 * `stream` are the tests' seams; the default reads process.stdin for at most ten seconds. Throws StdinTimeout when nothing came in time.
 */
export async function linkFromStdin(o: {
  readAll?: (() => Promise<string>) | undefined
  stream?: NodeJS.ReadableStream | undefined
  timeoutMs?: number | undefined
}): Promise<string> {
  const raw = o.readAll ? await o.readAll() : await readFirstLine(o.stream ?? process.stdin, o.timeoutMs ?? STDIN_MS)
  const first = raw.split(/\r?\n/)[0] ?? '' // the cap is for the first line, not for whatever else came in the same chunk
  return first.length > STDIN_CAP ? '' : first.trim()
}
