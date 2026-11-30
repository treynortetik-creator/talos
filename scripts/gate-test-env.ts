// The environment the gate's own tests (gate.test.ts, gate-push.test.ts) run gate.sh, gate-push.sh and the hook in. These
// tests also run inside a real gate (its `vitest related` step), and a gate run exports what it decides: gate-push.sh --from
// sets GATE_LANDING_HANDOFF, gate.sh sets TALOS_TEST_TIME_FACTOR, the heavy lock sets TALOS_HELD_LOCKS, a hook hands over
// GIT_DIR and friends. Inherited, those changed what the scripts under test printed (a landing gate silenced the small-machine
// notice, 2026-11-13). So every name the scripts read for the machine, its cores, the time factor, a handoff, a lock, the
// push lease or the private list is dropped here, by prefix where there is one, and each test sets only what it means to.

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
 * argv run under a wall-clock limit that kills its whole process group: a sync spawn blocks vitest's own test timeout, and
 * spawnSync's `timeout` kills only the first process, then waits on the pipes that a leftover child still holds (a broker
 * gate sat 55 min on a looping fake git, 2026-11-28). The child gets its own group; at the limit the group gets SIGKILL and
 * the run exits 124 with one line on stderr.
 */
export function groupLimited(seconds: number, argv: string[]): string[] {
  const perl =
    'my $t=shift; my $p=fork(); die "fork: $!" unless defined $p; if ($p==0) { setpgrp(0,0); exec @ARGV or exit 127 } ' +
    '$SIG{ALRM}=sub { kill "KILL", -$p; print STDERR "group-limited: did not finish in ${t} s, its process group was killed\n"; exit 124 }; ' +
    'alarm $t; waitpid($p,0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)'
  return ['/usr/bin/perl', '-e', perl, String(Math.max(1, Math.round(seconds))), ...argv]
}

/** This process's environment without anything a running gate or hook may have set, plus `extra`. */
export function gateTestEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !gateOwned(k)) out[k] = v
  return { ...out, ...extra }
}
