// The environment the gate's own tests (gate.test.ts, gate-push.*.test.ts) run gate.sh, gate-push.sh and the hook in. These
// tests also run inside a real gate (its `vitest related` step), and a gate run exports what it decides: gate-push.sh --from
// sets GATE_LANDING_HANDOFF, gate.sh sets TALOS_TEST_TIME_FACTOR, the heavy lock sets TALOS_HELD_LOCKS, a hook hands over
// GIT_DIR and friends. Inherited, those changed what the scripts under test printed (a landing gate silenced the small-machine
// notice, 2026-11-13). So every name the scripts read for the machine, its cores, the time factor, a handoff, a lock, the
// push lease or the private list is dropped here, by prefix where there is one, and each test sets only what it means to.

import { fileURLToPath } from 'node:url'

const GROUP_RUN = fileURLToPath(new URL('./gate/group-run.pl', import.meta.url))

/** Prefixes of every variable the gate scripts, the hook and the lock read for their own decisions. */
// BASH_FUNC_: an exported shell function (gate.sh and the broker export `git` to call it by absolute path). Inherited, the
// scripts under test skip a fake git on PATH, and a fake that execs "git" by name execs itself (a broker gate hung, 2026-11-28).
const PREFIXES = ['TALOS_', 'GATE_', 'CHECK_', 'HEAVY_LOCK_', 'CI_', 'WEB_SPECS_', 'WEB_LIMIT', 'BASH_FUNC_']

/** Single names: git's repository pointers (a hook sets them), the e2e worker count, and what the tests' fake tools read. */
const NAMES = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'E2E_WORKERS',
  'CALLS',
  'ON_TYPECHECK',
  'ON_EVERY_TYPECHECK',
  'WAIT_FOR_MARK',
  'LEASE_PROBE',
  'SLOW',
  'FAIL',
  'READERS_FAIL',
  'GATE_PUSH_READERS_MAX',
])

/**
 * Git's config-from-the-environment: the broker sets core.hooksPath=/dev/null this way (GIT_CONFIG_COUNT/KEY_n/VALUE_n) for its
 * own git. Inherited, every hook a test installs is silently skipped (16 gate-push tests red in a broker gate, 2026-11-28).
 */
const GIT_ENV_CONFIG = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/

/** True for a name the gate scripts or the tests' fakes read, which a test must never inherit. */
export function gateOwned(name: string): boolean {
  return NAMES.has(name) || GIT_ENV_CONFIG.test(name) || PREFIXES.some((p) => name.startsWith(p))
}

/**
 * argv run under the standard group limiter (scripts/gate/group-run.pl), as spawnSync's first two arguments: a sync spawn blocks
 * vitest's own test timeout, and spawnSync's `timeout` kills only the first process, then waits on the pipes that a leftover child
 * still holds (a broker gate sat 55 min on a looping fake git, 2026-11-28). At the limit the group gets INT, TERM, then KILL, and
 * the run exits 142. `stopWait` is the pause after INT and after TERM, long enough for a limiter inside (gate.sh has its own, 5 s
 * each) to stop its group first: that group is out of this one's reach once its limiter is killed.
 */
export function groupLimited(seconds: number, argv: string[], o: { stopWait?: number } = {}): [string, string[]] {
  const limit = String(Math.max(1, Math.round(seconds)))
  return ['/usr/bin/perl', [GROUP_RUN, '--stop-wait', String(o.stopWait ?? 12), limit, ...argv]]
}

/** This process's environment without anything a running gate or hook may have set, plus `extra`. */
export function gateTestEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !gateOwned(k)) out[k] = v
  return { ...out, ...extra }
}
