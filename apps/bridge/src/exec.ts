// Spawns an external command from an argv array. Never a shell: `{in}`, `{out}` and `{text}` are replaced inside single
// argv elements, so transcripts, file names or reply text can never become shell syntax.
export type ExecResult =
  | { ok: true; stdout: string; code: 0 }
  | { ok: false; reason: 'timeout' | 'exit' | 'spawn' | 'stopped'; code?: number; stderr?: string }

const MAX_STDOUT = 1_000_000

export function fillArgv(argv: string[], vars: Record<string, string>): string[] {
  return argv.map((a) => a.replace(/\{(in|out|text)\}/g, (m, k: string) => vars[k] ?? m))
}

export async function runArgv(
  argv: string[],
  timeoutMs: number,
  /** The child's whole environment (default: this process's). */
  env?: Record<string, string>,
  /** Run in a process group of its own and kill the whole group on a timeout or a stop (an install that starts helpers). */
  group = false,
  /** Ends the command early ('stopped'), the way a timeout does. */
  signal?: AbortSignal,
): Promise<ExecResult> {
  const [cmd, ...args] = argv
  if (!cmd) return { ok: false, reason: 'spawn' }
  if (signal?.aborted) return { ok: false, reason: 'stopped' }
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn([cmd, ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      ...(env ? { env } : {}),
      ...(group ? { detached: true } : {}),
    })
  } catch {
    return { ok: false, reason: 'spawn' }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort = () => {}
  const ended = new Promise<'timeout' | 'stopped'>((resolve) => {
    const end = (why: 'timeout' | 'stopped') => {
      try {
        if (group) process.kill(-proc.pid, 'SIGKILL')
        else proc.kill('SIGKILL')
      } catch {
        proc.kill('SIGKILL')
      }
      resolve(why)
    }
    timer = setTimeout(() => end('timeout'), timeoutMs)
    onAbort = () => end('stopped')
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  const finished = Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ])
  try {
    // A killed shell script can leave a grandchild holding the pipes open, so a timeout or a stop must not wait for them to close.
    const r = await Promise.race([finished, ended])
    if (r === 'timeout' || r === 'stopped') {
      finished.catch(() => {})
      return { ok: false, reason: r }
    }
    const [stdout, stderr, code] = r
    if (code !== 0) return { ok: false, reason: 'exit', code, stderr: stderr.slice(0, 500) }
    return { ok: true, stdout: stdout.slice(0, MAX_STDOUT), code: 0 }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
