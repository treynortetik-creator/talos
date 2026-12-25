// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b, the watcher's PATH prefix from commit 0fa3c084, and the CLI marker from commit 8c9654f3 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// How an SDK session's child is started: through the SDK's own `spawnClaudeCodeProcess` option, DETACHED, so the child leads its
// own process group. That is what the hub's proof needs (the pid of a process in the child's group must equal the entry's
// `pane_pid`, hub/server.ts checkWorkerProof) and what a stop needs (one signal reaches the child and everything under it).
// The contract is the SDK's (sdk.d.ts SpawnOptions / SpawnedProcess): a ChildProcess already satisfies it, and its stderr is
// read so the child never blocks on a full pipe. The SDK's own local spawn does the same with the same stdio.
//
// Two things beyond the group, from T3's spawnClaudeProcessGroup (kept in its order, with plain async in place of Effect):
// a watcher in the group that ends it when the pipe only this process holds is closed (so a crash of the bridge leaves no child
// behind), and the recording of what the child starts (descendants.ts), for the jobs that leave the group. Every child also gets a
// marker of its own in its environment (TALOS_SDK_CLI=<uuid>, new for each spawn): a job that left before it was recorded is found by it
// when the child has ended (marked.ts).
import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { processGroup, processStartTime } from '../proc-identity.ts'
import { signalOwnGroup, systemIdentity } from '../supervisor/proc.ts'
import { type CleanupAudit, type DescendantWatch, descendantWatch } from './descendants.ts'
import { DEFAULT_BOUNDS } from './group.ts'
import { type StartDiag, tailKeeper } from './start-diag.ts'

export type SpawnFn = typeof nodeSpawn

export type SpawnDeps = {
  /** Only release the launch gate once the caller has recorded this child. */
  allowLaunch?: () => boolean
  spawn?: SpawnFn
  /** A value that never changes for one process (proc-identity.ts), null when it cannot be read. */
  startOf?: (pid: number) => string | null
  reportCleanupProblem?: (text: string) => void
  audit?: CleanupAudit
  /** False while the child rests (no turn, no background task): what it starts is then looked at less often (descendants.ts). */
  working?: () => boolean
  /** What the child starts is recorded here (default: the process's own watch, descendants.ts). */
  watch?: DescendantWatch
  /** After the child ended on its own, how long what it left in its group has after SIGTERM before SIGKILL (group.ts DEFAULT_BOUNDS). */
  termMs?: number
}

// fd 4 gates the launch until this process has recorded the process it is about to become (a closed gate ends the shell). The shell
// enters the cwd itself: as a native cwd, a mount that hangs chdir would freeze this process. fd 3 is the pipe only this process
// holds: the watcher in the group ends the group (SIGTERM, then SIGKILL after 5 s) when it closes, even if this process was killed.
// The watcher's pid goes back over fd 4, so that this process can end it once the child has ended on its own (it would hold the group
// open for its 5 s). The watcher puts /usr/bin:/bin ahead of the inherited PATH: an earlier entry on a hung mount would block the lookup
// of `sleep`, so the KILL would never run and a CLI that ignores TERM would outlive Stop (T3 Code 0fa3c084).
const GROUP_WATCH_SCRIPT = [
  'read -r _ <&4 || exit 1',
  "{ trap '' TERM; PATH=/usr/bin:/bin${PATH:+:$PATH}; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 4<&- &",
  'echo $! >&4',
  'exec 4<&-',
  'cd -P -- "$1" || exit 125',
  'shift',
  'exec "$@" 3<&-',
].join('\n')

/** The child, its pid (which is also its group id) and its start time; `pid` is null when the spawn itself failed (the SDK then reports the error). */
export type Spawned = { proc: SpawnedProcess; pid: number | null; start: string | null } & StartDiag

/** The name of the variable that carries a child's marker. */
export const CLI_MARKER_ENV = 'TALOS_SDK_CLI'

/** A shell function exported through the environment (`BASH_FUNC_<name>%%`) could take over `kill`, `cd` or `read` in the watcher: none is passed on. */
function cleanEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  if (!env) return env
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('BASH_FUNC_')))
}

export function spawnDetached(o: SpawnOptions, d: SpawnDeps = {}): Spawned {
  // Relative to this process's cwd, as a native cwd is; the `./` keeps CDPATH out of it.
  const cwd = o.cwd ?? '.'
  const markerId = randomUUID() // never taken from the caller: a value it sets is overwritten
  const child: ChildProcess = (d.spawn ?? nodeSpawn)(
    '/bin/sh',
    ['-c', GROUP_WATCH_SCRIPT, 'talos-sdk-child', cwd.startsWith('/') ? cwd : `./${cwd}`, o.command, ...o.args],
    {
      env: { ...cleanEnv((o.env ?? process.env) as NodeJS.ProcessEnv), [CLI_MARKER_ENV]: markerId },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
      ...(o.signal ? { signal: o.signal } : {}),
      windowsHide: true,
    },
  )
  // read so the child never blocks on a full pipe; the end of it is kept for a start that fails (start-diag.ts)
  const tail = tailKeeper()
  child.stderr?.on('data', (b: Buffer | string) => tail.push(String(b)))
  const diag: StartDiag = {
    stderrTail: tail.text,
    exit: () => ({ code: child.exitCode, signal: child.signalCode }),
  }
  const pid = child.pid ?? null
  if (pid === null) return { proc: child as unknown as SpawnedProcess, pid: null, start: null, ...diag }
  // the process was just made here, so it is ours to end if its identity cannot be read (it may already be gone)
  const start = (d.startOf ?? ((p) => processStartTime(p)))(pid)
  const watch = d.watch ?? descendantWatch
  type Pipe = NodeJS.ReadWriteStream & { destroy?: () => void }
  const [, , , lifeline, gate] = child.stdio as unknown as Array<Pipe | null>
  // A child that is gone before the gate is written (a start that was replaced, an abort) makes the write fail with EPIPE: that ends
  // the child, and is never an unhandled error of this process.
  for (const p of [lifeline, gate]) p?.on('error', () => child.kill('SIGKILL'))
  let watcher = 0
  gate?.on('data', (b: Buffer) => {
    const n = Number(String(b).trim())
    if (Number.isSafeInteger(n) && n > 1) watcher = n
  })
  const termMs = d.termMs ?? DEFAULT_BOUNDS.termMs
  child.once('exit', () => {
    // The leader is gone. What is left in its group gets SIGTERM, and SIGKILL after the wait (an MCP server or a git run may still be
    // writing); every signal goes through the guarded signalOwnGroup. The watcher would hold the group open, so it is ended first,
    // by pid, only while it is still a member of this group (a reused pid is not).
    if (watcher > 1 && processGroup(watcher) === pid) {
      try {
        process.kill(watcher, 'SIGKILL')
      } catch {
        // gone
      }
    }
    lifeline?.destroy?.()
    gate?.destroy?.()
    if (d.allowLaunch && !d.allowLaunch()) return // the gate never opened
    if (start === null) return
    signalOwnGroup(systemIdentity, pid, start, 'SIGTERM')
    const timer = setTimeout(() => {
      signalOwnGroup(systemIdentity, pid, start, 'SIGKILL')
      void watch.sweep(pid, start)
    }, termMs)
    timer.unref?.()
  })
  // The caller records the pid in the same turn of the event loop, so the child is let go on the next one: it never runs unrecorded.
  setImmediate(() => {
    if (d.allowLaunch && !d.allowLaunch()) gate?.end()
    else if (start === null) child.kill('SIGKILL')
    else if (child.exitCode === null && child.signalCode === null) {
      watch.track(pid, start, d.audit, d.reportCleanupProblem, `${CLI_MARKER_ENV}=${markerId}`, d.working)
      gate?.end('ready\n')
    }
  })
  return { proc: child as unknown as SpawnedProcess, pid, start, ...diag }
}
