// What a child's failed start leaves for the owner to read: the end of what it wrote to stderr and how it ended.
// The stderr can hold anything the child printed (prompt text, file content, tool output, short opaque tokens that no redaction
// recognizes), and an audit line goes to supervisor.log, which `talos-app logs`, `talos-app report` and the bug reporter read and may
// send on. So the stderr never goes into an audit line: it is written, cleaned as far as the redaction can, to a local file (0600, no
// link followed, the last few kept) and the audit line carries only that file's name, the exit, and the error's short redacted message.
import { closeSync, constants, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { redact } from '../redact.ts'

/** How much of a child's stderr is kept in memory (the end of it). */
export const STDERR_TAIL_BYTES = 8192
/** The error's message in an audit line. */
export const AUDIT_ERROR_CHARS = 300
/** The folder under the app home that holds the stderr files, and how many of them are kept. */
export const START_LOG_DIR = join('problems', 'sdk-start')
export const START_LOGS_KEPT = 5

/** What the spawn hook hands back about the child, for the code that finds out the start failed. */
export type StartDiag = {
  stderrTail: () => string
  /** How the child ended; both null while it runs. */
  exit: () => { code: number | null; signal: string | null }
}

/**
 * A tail of at most `max` characters that keeps whole lines. When the front was cut, everything up to the first line break goes (the
 * cut may be inside a key or a password, which no redaction can know), and a tail that has no line break after the cut is empty.
 */
export function tailKeeper(max = STDERR_TAIL_BYTES): { push: (chunk: string) => void; text: () => string } {
  let text = ''
  let cut = false
  return {
    push(chunk) {
      text += chunk
      if (text.length > max) {
        text = text.slice(text.length - max)
        cut = true
      }
    },
    text() {
      if (!cut) return text
      const nl = text.indexOf('\n')
      return nl < 0 ? '' : text.slice(nl + 1)
    },
  }
}

type Paths = { userHome?: string; appHome?: string }
const clean = (s: string, o: Paths) => redact(s, { userHome: process.env.HOME || homedir(), ...o })

/** The whole text is cleaned first, then cut (a cut text can hide the start of a secret from the redaction); the front goes, at a line break. */
function cleanedTail(text: string, o: Paths, max: number): string {
  const all = clean(text, o)
  if (all.length <= max) return all
  const cut = all.slice(all.length - max)
  const nl = cut.indexOf('\n')
  return nl < 0 ? cut : cut.slice(nl + 1)
}

/** Writes the cleaned stderr tail to `<home>/problems/sdk-start/`, keeps the last few files, and returns the new file's name (undefined: nothing written). */
export function saveStderrTail(home: string, tail: string, o: Paths = {}): string | undefined {
  const text = cleanedTail(tail.trim(), { appHome: home, ...o }, STDERR_TAIL_BYTES)
  if (!text) return undefined
  try {
    const dir = join(home, START_LOG_DIR)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const name = `sdk-start-${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}.log`
    const fd = openSync(
      join(dir, name),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      writeSync(fd, `${text}\n`)
    } finally {
      closeSync(fd)
    }
    const old = readdirSync(dir)
      .filter((n) => /^sdk-start-.*\.log$/.test(n))
      .sort()
      .slice(0, -START_LOGS_KEPT)
    for (const n of old) unlinkSync(join(dir, n))
    return name
  } catch {
    return undefined // a diagnosis that cannot be written never fails the start's own handling
  }
}

/**
 * The fields for the audit line of a failed start: the error's message (cleaned, then cut short), the exit code or signal when the child ended,
 * and `stderr_file`, the name of the file in `<home>/problems/sdk-start/` that holds the end of its stderr. Never the stderr itself.
 */
export function startFailureFields(
  error: unknown,
  diag: StartDiag | undefined,
  o: Paths & { home?: string } = {},
): Record<string, string> {
  const message = error instanceof Error ? error.message : String(error)
  // only the front of the cleaned message is kept, so what is read from a very long one is bounded first
  const out: Record<string, string> = { error: cleanedFront(message.slice(0, 20_000), o) }
  const tail = diag?.stderrTail() ?? ''
  const file = o.home && tail.trim() ? saveStderrTail(o.home, tail, o) : undefined
  if (file) out.stderr_file = file
  const exit = diag?.exit()
  if (exit?.code != null) out.exit_code = String(exit.code)
  if (exit?.signal) out.exit_signal = exit.signal
  return out
}

function cleanedFront(text: string, o: Paths): string {
  const all = clean(text, o)
  return all.length > AUDIT_ERROR_CHARS ? `${all.slice(0, AUDIT_ERROR_CHARS)}…` : all
}
