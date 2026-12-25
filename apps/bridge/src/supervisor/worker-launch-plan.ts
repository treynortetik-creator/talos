// What a thread session's plan takes of its settings: which launch fields cannot be read (unreadOpts) and one start's launch with the
// extra lock's last check (workerLaunch). The plan side of a start (workers-wiring.ts); what a running session's launch is compared
// with is worker-lifecycle/worker-launch.ts.
import { ThreadSessionOptsStrict, type WorkerUnreadOpt } from '@talos-app/protocol'
import { osSandboxRecheck, SWITCH_UNREADABLE_NOTE } from '../guards/os-sandbox.ts'
import { mcpLauncherPath, mcpRecheck } from '../guards/os-sandbox-mcp.ts'

// compact_window: one that cannot be read starts the thread as unset, but is no leave to compact it (sdk-thread/sleep-compact.ts)
const LAUNCH_FIELDS = ['cwd', 'model', 'effort', 'compact_window'] as const

/**
 * Which launch fields of a thread's session_opts cannot be read (each falls back to its default when read): the whole object when
 * it is not one. A field that is absent is not unread: its default is what the owner chose.
 */
export function unreadOpts(
  raw: unknown,
  isObject: boolean,
  fields: ReadonlyArray<(typeof LAUNCH_FIELDS)[number]> = LAUNCH_FIELDS,
): { optsUnread?: WorkerUnreadOpt[] } {
  if (!isObject) return { optsUnread: ['session_opts'] }
  const o = (raw ?? {}) as Record<string, unknown>
  const bad = fields.filter((k) => o[k] !== undefined && !ThreadSessionOptsStrict.shape[k].safeParse(o[k]).success)
  return bad.length > 0 ? { optsUnread: bad } : {}
}

/** One start's launch; with the extra lock on it carries the check the host runs as its last step before the process starts. */
export function workerLaunch(
  thread: string,
  argv: string[],
  spec: { cwd: string; env: Record<string, string> },
  lock: { home: string; folder: string; mcp?: { file: string; bytes: string } } | null,
  unreadable = false,
) {
  return {
    launch: {
      session: `t-${thread}`,
      argv,
      cwd: spec.cwd,
      env: spec.env,
      ...(lock
        ? {
            // the lock's own check, then the locked MCP file (still the bytes that were planned, one name) and its launcher
            beforeStart: () =>
              osSandboxRecheck(lock.home, lock.folder)() ??
              (lock.mcp ? mcpRecheck(lock.mcp.file, lock.mcp.bytes, mcpLauncherPath(lock.home))() : null),
          }
        : {}),
    },
    ...(unreadable ? { lockNote: SWITCH_UNREADABLE_NOTE } : {}),
  }
}
