// The thread-state hook's command and table (kit/hooks/thread-state.py), shared by the settings builder (worker-spec.ts) and a Talos
// distro's validator (rootedHookOnly derives the expected table from threadStateHookEntries): one source for both.
import { dirname, join } from 'node:path'
import { STATE_HOOK } from './worker-hook.ts'
import type { HookFixed } from './worker-spec.ts'

type Json = Record<string, unknown>

export const shq = (v: string) => `'${v.replaceAll("'", "'\\''")}'`

/** The hook's locale: the Mac names en_US.UTF-8; a Linux box may have no such locale, and C.UTF-8 is always there. */
export const HOOK_LANG = 'C.UTF-8'

/** The line the thread-state hook's clean shell runs: `$0` the copy, `$1` the interpreter, `$2` the mode, `$3` the agent folder, `$4` the bytecode prefix. */
export const STATE_HOOK_CLEAN_LINE = '[ -f "$0" ] || exit 0; exec "$1" -B -X "pycache_prefix=$4" -I -S "$0" "$2" "$3"'
/** Where the thread-state hook's bytecode would go: nowhere (-B writes none, and none is read from workers/_hook beside the script). */
const STATE_HOOK_PYCACHE = '/nonexistent'

/**
 * The thread-state hook's command (kit/hooks/thread-state.py), built like the permission hook's: a copy from the verified release
 * run by the resolved python3, isolated, in a clean environment where the role, the thread, the agent folder and the home are fixed
 * here and never the session's own (a thread folder's settings `env` cannot change whose state it reads). Only XDG_STATE_HOME
 * passes through, as it picks where the thread's compaction carry is kept, the same folder Main's hooks use.
 */
export function threadStateHookCommand(
  script: string,
  python: string,
  mode: 'inject' | 'save',
  fixed: HookFixed,
  agentDir: string,
  board?: string,
): string {
  const set = [
    `HOME=${shq(fixed.home)}`,
    'PATH=/usr/bin:/bin',
    `LANG=${HOOK_LANG}`,
    'TALOS_SESSION_ROLE=worker',
    `TALOS_APP_WORKER_THREAD=${shq(fixed.thread)}`,
    `CLAUDE_PROJECT_DIR=${shq(agentDir)}`,
    ...(fixed.memory === false ? ['TALOS_THREAD_STATE_OFF=1'] : []),
    ...(board ? [`TALOS_APP_THREAD_BOARD=${shq(board)}`] : []), // a lead: its BOARD.md is the state file; another thread in a lead's folder: <folder>/.talos-threads/<id>.state.md
    `XDG_STATE_HOME="\${XDG_STATE_HOME-}"`,
  ]
  return `f=${shq(script)}; exec /usr/bin/env -i ${set.join(' ')} /bin/sh -c ${shq(STATE_HOOK_CLEAN_LINE)} "$f" ${shq(python)} ${mode} ${shq(agentDir)} ${shq(STATE_HOOK_PYCACHE)}`
}

/**
 * The thread-state hook's two entries, one source for the builder (withThreadStateHooks) and for a Talos distro's validator
 * (rootedHookOnly derives the expected table from it): SessionStart on every boundary, PreCompact for the save.
 */
export function threadStateHookEntries(
  script: string,
  python: string,
  fixed: HookFixed,
  agentDir: string,
  board?: string,
): { SessionStart: Json[]; PreCompact: Json[] } {
  const entry = (mode: 'inject' | 'save', matcher?: string): Json => ({
    ...(matcher ? { matcher } : {}),
    hooks: [
      { type: 'command', timeout: 5, command: threadStateHookCommand(script, python, mode, fixed, agentDir, board) },
    ],
  })
  return {
    SessionStart: [entry('inject', 'startup|resume|clear|compact|fork')],
    PreCompact: [entry('save')],
  }
}

/** A Talos distro's thread-state script: beside the permission hook, in root's own release (never a copy in the Talos home). */
export const rootedStateScript = (hookScript: string): string => join(dirname(hookScript), STATE_HOOK)
