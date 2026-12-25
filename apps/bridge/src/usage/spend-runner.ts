// One question to the owner's own Claude Code, with no model call: "what is my usage?" (the `get_usage` control request,
// docs/CLAUDE-CODE.md). The company spend meter needs it because a claude.ai Team or Enterprise seat shows its extra-usage
// limit nowhere else: not in the status line, not in the mod. The process is run the way the permission explainer's is
// (permission/explainer.ts): a scrubbed environment, a fresh empty folder, flags that turn every extension off, and its whole
// process group killed on a timeout, on a long answer, on close and when it is done.
//
// Nothing here reads the account. The answer goes back to the caller as it came, and a failure is only a fixed reason code
// (never the error's text, which can name a path). Talos never calls an API for this and never types into a pane.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { explainEnv } from '../permission/explainer.ts'
import { CLAUDE_KEEP_DAYS } from '../supervisor/worker-quiet-settings.ts'

/** Past this the CLI is killed (its whole group): the answer arrives in about a fifth of a second when it works at all. */
export const USAGE_TIMEOUT_MS = 20_000
/** More output than this is not an answer. */
export const USAGE_OUTPUT_MAX = 256 * 1024

/** The exact command line (after the claude path). Each flag is documented in docs/CLAUDE-CODE.md. */
export function usageArgv(): string[] {
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--tools',
    '',
    '--safe-mode',
    '--no-chrome',
    '--disable-slash-commands',
    '--setting-sources',
    'project',
    '--settings',
    `{"disableAllHooks":true,"disableClaudeAiConnectors":true,"cleanupPeriodDays":${CLAUDE_KEEP_DAYS}}`,
  ]
}

/** The same scrubbed environment as the explainer's: no inherited session markers, no API key, every extension off. */
export const usageEnv = (parent: Record<string, string | undefined>): Record<string, string> => explainEnv(parent)

const STDIN =
  `${JSON.stringify({ type: 'control_request', request_id: 'r0', request: { subtype: 'initialize' } })}\n` +
  `${JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'get_usage', skip_behaviors: true } })}\n`

export type UsageRun = { ok: true; answer: Record<string, unknown> } | { ok: false; reason: string }
export interface UsageRunner {
  run(): Promise<UsageRun>
  /** Kill what is still running and refuse new work (the bridge is stopping). */
  close(): void
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What one stdout line says about request r1: its response object, 'refused' for an error or an odd one, undefined for anything else. */
function answerOf(line: string): Record<string, unknown> | 'refused' | undefined {
  let m: unknown
  try {
    m = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObj(m) || m.type !== 'control_response' || !isObj(m.response) || m.response.request_id !== 'r1')
    return undefined
  return m.response.subtype === 'success' && isObj(m.response.response) ? m.response.response : 'refused'
}

/** Kills the CLI and everything it started: it runs in its own process group. */
function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}

export type UsageRunnerOptions = {
  claude: string
  /** The environment to scrub and pass on; default `process.env`. */
  env?: Record<string, string | undefined>
  timeoutMs?: number
  /** Makes the empty folder the CLI runs in. */
  mkdtemp?: () => string
}

export function createUsageRunner(o: UsageRunnerOptions): UsageRunner {
  const timeoutMs = o.timeoutMs ?? USAGE_TIMEOUT_MS
  const live = new Set<number>()
  let closed = false

  async function run(): Promise<UsageRun> {
    if (closed) return { ok: false, reason: 'closed' }
    let cwd: string | undefined
    let pid: number | undefined
    let stdin: { end(): unknown } | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      cwd = (o.mkdtemp ?? (() => mkdtempSync(join(tmpdir(), 'talos-usage-'))))()
      const proc = Bun.spawn([o.claude, ...usageArgv()], {
        cwd,
        env: usageEnv(o.env ?? process.env),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'ignore',
        detached: true,
        killSignal: 'SIGKILL',
      })
      pid = proc.pid
      stdin = proc.stdin
      live.add(pid)
      proc.stdin.write(STDIN)
      proc.stdin.flush()
      const timedOut = new Promise<'timeout'>((r) => {
        timer = setTimeout(() => r('timeout'), timeoutMs)
      })
      const read = (async (): Promise<UsageRun | 'eof'> => {
        const dec = new TextDecoder()
        let size = 0
        let tail = ''
        for await (const chunk of proc.stdout as AsyncIterable<Uint8Array>) {
          size += chunk.byteLength
          if (size > USAGE_OUTPUT_MAX) return { ok: false, reason: 'answer too long' }
          const lines = (tail + dec.decode(chunk, { stream: true })).split('\n')
          tail = lines.pop() ?? ''
          for (const line of lines) {
            const a = answerOf(line)
            if (a === 'refused') return { ok: false, reason: 'refused' }
            if (a) return { ok: true, answer: a }
          }
        }
        const last = answerOf(tail)
        if (last === 'refused') return { ok: false, reason: 'refused' }
        return last ? { ok: true, answer: last } : 'eof'
      })()
      const res = await Promise.race([read, timedOut])
      clearTimeout(timer)
      if (closed) return { ok: false, reason: 'closed' }
      if (res === 'timeout') return { ok: false, reason: 'timeout' }
      if (res !== 'eof') return res
      let exitTimer: ReturnType<typeof setTimeout> | undefined
      const code = await Promise.race([
        proc.exited,
        new Promise<null>((r) => {
          exitTimer = setTimeout(() => r(null), 1000)
        }),
      ])
      clearTimeout(exitTimer)
      return code === 0 ? { ok: false, reason: 'no answer' } : { ok: false, reason: `exit ${code ?? 'unknown'}` }
    } catch {
      return { ok: false, reason: 'could not run' } // never the error's text: it can name paths
    } finally {
      clearTimeout(timer)
      try {
        stdin?.end()
      } catch {
        // the process is gone already
      }
      if (pid !== undefined) {
        killGroup(pid) // the answer is in (or none is coming): nothing it started may outlive the call
        live.delete(pid)
      }
      if (cwd !== undefined)
        try {
          rmSync(cwd, { recursive: true, force: true })
        } catch {
          // the folder is empty and in the temp area: the system clears it
        }
    }
  }

  return {
    run,
    close() {
      closed = true
      for (const pid of live) killGroup(pid)
    },
  }
}
