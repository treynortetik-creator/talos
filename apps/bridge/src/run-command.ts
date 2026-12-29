import { spawn, spawnSync } from 'node:child_process'
import { waitChild } from './child-wait.ts'

export type RunResult = { code: number; out: string }
/** What a caller may ask of one run: a time limit, and a whole environment for the command (none: it inherits this process's). */
export type RunOpts = { timeoutMs?: number; env?: Record<string, string | undefined> }
export type Run = (cmd: string[], cwd: string, opts?: RunOpts) => RunResult

/** Runs a command with an argument vector (never a shell). stdout and stderr come back together, trimmed. 127 when it can't start. A number is a time limit in ms. */
export function runCommand(cmd: string[], cwd: string, opts?: number | RunOpts): RunResult {
  const o: RunOpts = typeof opts === 'number' ? { timeoutMs: opts } : (opts ?? {})
  try {
    const r = spawnSync(cmd[0] as string, cmd.slice(1), {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(o.timeoutMs ? { timeout: o.timeoutMs } : {}),
      ...(o.env ? { env: o.env } : {}),
    })
    if (r.error) return { code: 127, out: r.error.message }
    return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}`.trim() }
  } catch (e) {
    return { code: 127, out: (e as Error).message }
  }
}

export type AsyncRunResult = { code: number; stdout: string; stderr: string }
export type AsyncRunOpts = { env?: Record<string, string | undefined> }

/**
 * runCommand without blocking the event loop, with its own environment.
 * stdout and stderr come back apart (git prints an object id on stdout and warnings on stderr). 127 when it can't start.
 * It returns once the command exits (plus a short grace for its output), even when a background child still holds its output.
 */
export function runCommandAsync(cmd: string[], cwd: string, opts: AsyncRunOpts = {}): Promise<AsyncRunResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd[0] as string, cmd.slice(1), {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(opts.env ? { env: opts.env } : {}),
      })
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: (e as Error).message })
      return
    }
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (code: number) => {
      if (done) return
      done = true
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve({ code, stdout: stdout.replace(/\n$/, ''), stderr: stderr.trim() })
    }
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      stdout += d
    })
    child.stderr?.setEncoding('utf8').on('data', (d: string) => {
      stderr += d
    })
    let spawnError = ''
    child.on('error', (e) => {
      spawnError ||= e.message
    })
    // 'close' waits for every holder of the pipes, and a child of the command (a hook's background job) may hold them for
    // good: the exit of the command itself, plus a short grace for its output, is enough.
    void waitChild(child, { deadlineMs: Number.POSITIVE_INFINITY }).then((end) => {
      if (end.how === 'error') {
        stderr = spawnError
        return finish(127)
      }
      finish(end.code ?? 1)
    })
  })
}
