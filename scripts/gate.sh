#!/usr/bin/env bash
# The one gate every push goes through (the pre-push hook runs it; builders run it by hand before they push). It REFUSES on
# any failure, and when it cannot run at all. In this order. A check
# (types, lint, notices, personal, tokens, ...) stops the gate where it fails, since everything after it would be wasted. A test step
# (swift, the suites) does not: the others still run, and the end has one "gate: REFUSED: <step> failed (above)" line for each red one,
# so one round finds them all. A test step runs in a process group of its own, ended when the gate is stopped (scripts/gate/side-by-side.sh).
# With the whole bridge suite planned, the contract suite and the bridge's schedules tests run first, alone (they wait on real time, as
# CI runs them), then Vitest and the rest of the bridge suite side by side. With a Swift build planned, the personal scan runs beside it.
#   1. typecheck  the whole workspace (pnpm typecheck: tsgo by default, TALOS_TYPECHECK=tsc for tsc; scripts/typecheck.mjs picks), and apps/nyx (npm run typecheck there) when the change touches it
#   2. lint       biome check . (the whole tree)
#   2a. notices   builds the web bundle, then pnpm notices:check: THIRD_PARTY_NOTICES.md against what the bundle ships (CI's check job runs it too)
#   3. personal   check-no-personal on the working tree, with the maintainer's private list when this checkout or the main
#                 checkout of the repository has one (it says so when there is none)
#   3a. tokens   scripts/check-token-shapes.sh: no provider token shape (Slack, GitHub, AWS, Stripe, OpenAI, ...) in any tracked file; the fast gate reads only the lines this change adds (--base)
#   4. retries    no test retry anywhere (scripts/ci-no-retries.test.ts: configs, commands, test files), refuses on any retry above 0
#   4a. timing    the timing lint over this change's added and changed test lines (scripts/timing-lint.ts --changed <base>): a literal
#                 wait or timeout not scaled by the time factor, a test whose waits outrun its timeout, or a skipped test that does not say why
#                 (no `// skip: <why>` on the line or the line before), refuses
#   4c. pre-land  (--checks-only only) the land broker's cheap pre-land tests (scripts/tmp-sweep.test.ts, setup-docs-public.test.ts, pane-strings.test.ts: the
#                 same three scripts/land-broker.sh runs, PRE_DEFAULT), so a branch that would be refused there is refused here first
#   4a'. test-delta  one line, information only: the test cases the change adds and removes (scripts/test-delta.ts), never refuses
#   4b. swift     "swift build (<package>)": swift build --build-tests, then swift test --skip-build (apps/desktop: its Core tests
#                 only), in each SwiftPM package a changed *.swift file or Package.swift / Package.resolved belongs to, and in
#                 apps/desktop for a path in scripts/ci-desktop-gate.sh's list, in the fast gate too. Not a Mac, or no swift: REFUSED (land it from a Mac), except --light off a Mac, which skips it
#   5. suites     the tests the change touches, from the changed paths against the base (see `plan_suites`; more than 500 changed files run the whole suites of the areas they touch, except --light); --full runs every
#                 Vitest project and the whole bridge suite instead (no browser tests: they are ad-hoc live runs, docs/CI-LOCAL.md). All but --checks-only and --light also run the bridge contract suite, whatever changed
# Usage: scripts/gate.sh [--full | --fast | --direct | --light] [--base <ref>] [--plan] [--checks-only]
#        scripts/gate.sh --push [--full] [<remote> [<branch>]]   the one way to push: rebase, gate, push, retry a race
#                 (gate-push.sh); it gates with --fast, or with the full gate when given --full.
#        scripts/gate.sh --push --approved <full sha> [--full]   push exactly that sha or nothing, never rebased
#                 (exit 6: main moved, nothing pushed; exit 7: pushed or on main, but not confirmed)
#   --base <ref>  what the change is measured against (default: the merge base with origin/main)
#   --plan        print what it would run and exit 0, running nothing (tests and a look before a long run)
#   --checks-only typecheck, lint, notices, personal, tokens, retries, timing and pre-land, no suites (gate-push.sh after a race whose new commits touch none of
#                 this change's tests; CI runs everything after the merge). Passed on a clean tree, it writes the checks-only stamp for
#                 HEAD (refs/checks-ok/<sha>, scripts/gate/checks-stamp.sh): the land broker refuses a ready ref with no stamp for its tip
#   --light       the checks, vitest related (niced, CI_WORKERS workers or 4, never the heavy lock) and the AFFECTED bridge bun test files (the changed ones, the direct importers of a changed bridge file, the guards that read it; niced, 2 at a time; a change that plans the whole bridge suite runs only those and says the whole suite runs at Gate B), plus a fixed list of repo-sweep bridge tests (LIGHT_SWEEP_TESTS) when apps/bridge/src changes; no e2e or browser specs, never the whole bridge suite, never the full gate. Swift is built where
#                 the change plans it on a Mac, and skipped (one line says so) elsewhere. The pre-push hook runs it for a push of
#                 refs/heads/sdk alone (scripts/pre-push.sh); a Mac builds the sdk tip later
#   --fast        the checks, vitest related, and of the bridge tests only the changed ones, the ones that import a changed
#                 file directly and the guards that read it (scripts/gate-fast.sh), and takes no heavy lock. CI runs everything else after
#                 the push. A change on the keep-out list (scripts/gate-fast-keepout.txt) or
#                 one the import scan cannot follow runs the full gate instead, and says why. A change to only test files
#                 (*.test.ts, *.test.tsx, *.spec.ts, Swift Tests/) is fast too, wherever they are. Its personal step scans this change only (its files and commit messages, base..HEAD); the full gate, the whole tree
#   --direct      the day's landings (the owner, 12-23: quick tests on small bundles, full tests overnight): the checks, the Swift build,
#                 and only the tests that belong to the change: the changed ones, those that import a changed file themselves, and those
#                 that read it (gate-reads, by name). The one whole suite: web and protocol, both, for a change to either or to a
#                 source they import (plan_suites; --fast and the longer gate have it too). No other whole suite, no contract
#                 suite; the night's release run has them. A change to
#                 the gate itself or the build and test config (scripts/gate-wide-inputs.txt), or to sign-in, keys or permissions (docs/protected-paths.txt), gets --fast's gate instead, and says so
# It checks the files on disk. Run from the pre-push hook, the hook first makes sure those are the ones being pushed.
set -uo pipefail
# GS: where this script and the gate's own machinery live (the folder it was started from), read before the cd below. The tree under
# test is the folder the gate is run in. Normally the two are the same checkout (GS is its scripts/); the land broker runs the gate from
# its pinned checkout of main against a ref's tree, so a ref cannot change the gate that gates it (docs/CI-MACHINES.md).
GS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# the run outside's mark on the factor it hands over (see "how long a test may take", below): read once, then gone, before
# anything is spawned, so no step, test or CI record ever sees it
TF_SOURCE="${TALOS_TIME_FACTOR_SOURCE:-}"
unset TALOS_TIME_FACTOR_SOURCE
# the full pass number the lander gives a push (CI_PASS_NUMBER): out of the environment before anything is spawned, so no step or test
# sees it. Never printed. It goes on only to the gate of the push and, from there, to the run under the heavy lock (fp_gate)
unset FP_NUMBER
FP_NUMBER="${CI_PASS_NUMBER:-}"
unset CI_PASS_NUMBER
# the nightly lane's dense race test (jobs-check.sh sets it there only): a landing gate never runs it, whatever it inherited
unset TALOS_RACE_DENSE
# GATE_GIT (set by the land broker): git is always this file, never whatever PATH finds first (a test may have planted one)
if [ -n "${GATE_GIT:-}" ]; then git() { "$GATE_GIT" "$@"; }; export -f git; fi
cd "$(git rev-parse --show-toplevel)" || exit 2
# Run from a hook, git hands over where this repository is (GIT_DIR and the like; in a linked worktree, always). The tests make
# git repos of their own, and with these set their git would read this one instead. The gate's own git finds the repository
# from the folder it is in.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES

[ "${1:-}" = --push ] && { shift; CI_PASS_NUMBER="$FP_NUMBER" exec bash "$GS/gate-push.sh" "$@"; }
NYX=0
FULL=0 PLAN=0 CHECKS_ONLY=0 LIGHT=0 BASE="" IN_LOCK=0 FP_PUSH=0 COREPACK=0 FAST=0 DIRECT=0 READERS=0 READ_FILES=()
ARGS=("$@") # as given: the suites run again under the heavy lock with the same options (see the suites, below)
while [ $# -gt 0 ]; do
  case "$1" in
    --approved | --approved=*) echo "gate: --approved goes with --push: scripts/gate.sh --push --approved <full sha> [--full]" >&2; exit 64 ;;
    --push-gate) FP_PUSH=1 ;; # internal: the gate of a push, told to its own run under the heavy lock
    --in-heavy-lock) IN_LOCK=1 ;; # internal: this run is the suites only, inside scripts/heavy-lock.sh
    --full) FULL=1 ;;
    --fast) FAST=1 ;;
    --direct) DIRECT=1 ;;
    --plan) PLAN=1 ;;
    --readers) # the rest are files: print the tests that read them (gate-push.sh's rebase-clean pass), run nothing
      shift
      READERS=1 READ_FILES=("$@")
      set --
      continue
      ;;
    --checks-only) CHECKS_ONLY=1 ;;
    --light) LIGHT=1 ;;
    --base)
      shift
      BASE="${1:-}"
      ;;
    -h | --help)
      sed -n '2,33p' "$0"
      exit 0
      ;;
    *)
      echo "gate: unknown option $1" >&2
      exit 64
      ;;
  esac
  shift
done

say() { printf 'gate: %s\n' "$*" >&2; }
# (after the cd to the top: every script here is named from the top, so a gate run from a sub-folder finds it too)
[ -f "$GS/talos-machine.sh" ] || {
  say "REFUSED: scripts/talos-machine.sh is missing: this checkout is incomplete"
  exit 1
}
# shellcheck source=scripts/talos-machine.sh
. "$GS/talos-machine.sh"
# --fast's planning, both counts (fast_plan and FAST_CHECK_JS). A copy of the gate without it (its own tests) is never fast.
FAST_CHECK_JS=""
if [ -f "$GS/gate-fast.sh" ]; then
  # shellcheck source=scripts/gate-fast.sh
  . "$GS/gate-fast.sh"
else
  fast_plan() {
    FAST=0
    FAST_WHY="scripts/gate-fast.sh is missing"
  }
fi
# The test steps (tstep, rstep, the swift tests, gate-push.sh's pass) run inside the live-install fence (scripts/live-fence.sh): a
# no-op unless a live Talos is on this Mac. Checks (typecheck, lint, ...) are not fenced.
# shellcheck source=scripts/live-fence.sh
[ -f "$GS/live-fence.sh" ] && . "$GS/live-fence.sh"
export TALOS_LIVE_FENCE_NO_LOCK=1 # the gate runs its test steps (vitest, swift) at once: no per-worktree lock between them (the heavy lock and the stamp guard a second gate)
ftwrap() { if declare -F live_fence_run >/dev/null; then live_fence_run twrap "$@"; else twrap "$@"; fi; }
# GATE_TEST_WRAP: a command prefix (words split on spaces) the TEST steps run under; only the land broker sets it (scripts/land-broker.sh:
# scripts/gate/broker-test-wrap.sh, the seatbelt of scripts/gate/broker-test.sb). Unset, twrap runs the command as it always did. A shell
# function is run as it is: it wraps the commands it starts itself.
twrap() {
  if [ -n "${GATE_TEST_WRAP:-}" ] && [ "$(type -t "$1")" != function ]; then
    local -a w
    read -r -a w <<<"$GATE_TEST_WRAP"
    "${w[@]}" "$@"
  else
    "$@"
  fi
}
# A test step that fails only on tests failing on main's tip already, which this change does not touch: excused, when
# gate.sh --push asks (tstep, scripts/gate-excuse.sh). Without the file a test step is a plain step.
if [ -f "$GS/gate-excuse.sh" ]; then
  # shellcheck source=scripts/gate-excuse.sh
  . "$GS/gate-excuse.sh"
else
  tstep() { local n="$1"; shift; step "$n" twrap "$@"; }
  rstep() { local n="$1"; shift; step "$n" twrap "$@"; }
fi
trap 'say "stopped"; exit 130' INT TERM

# ---- how long a test may take here ------------------------------------------------------------------------------------------
# Every test budget is multiplied by TALOS_TEST_TIME_FACTOR (vitest.config.ts, apps/bridge/scripts/test-parallel.ts, the testkit's
# t(ms)). One set already wins; else the rule in scripts/talos-machine.sh (talos_time_factor: the core floor, 3 on 4 cores or
# fewer, and the load measured now: x2 past half a process per core, then ceil(load / cores), cap 4). GATE_CORES is a test's
# own core count, never set otherwise. CORES_RAW is what was read (the small-machine notice below takes only a real count, 1 to
# 4); CORES is that as a number for the factor.
# The suites' run inside the heavy lock (--in-heavy-lock) may start long after (a wait of 100 minutes and more), under another
# load. When this gate worked out the factor itself (TF_MINE), it says so on that run's command alone
# (TALOS_TIME_FACTOR_SOURCE=gate, never exported), and that run samples the load again and keeps the higher of the two, never
# lower than the start's. A factor set by hand, or by CI, carries no mark and still wins unchanged.
CORES_RAW="${GATE_CORES:-$(cores_here)}"
CORES="$CORES_RAW"
case "$CORES" in '' | *[!0-9]* | 0) CORES=1 ;; esac
TF_MINE=0
if [ "$IN_LOCK" = 1 ] && [ "$TF_SOURCE" = gate ] && [ -n "${TALOS_TEST_TIME_FACTOR:-}" ]; then
  TF_START="$TALOS_TEST_TIME_FACTOR"
  TALOS_TEST_TIME_FACTOR=""
  talos_time_factor "$CORES"
  TALOS_TEST_TIME_FACTOR="$(awk -v a="$TF_START" -v b="$TALOS_TEST_TIME_FACTOR" 'BEGIN { print (a + 0 > b + 0 ? a : b) }')"
  TIME_FACTOR_WHY="${TIME_FACTOR_WHY%, sampled at the start}, sampled again in the heavy lock (was $TF_START at the start): x$TALOS_TEST_TIME_FACTOR"
else
  [ -n "${TALOS_TEST_TIME_FACTOR:-}" ] || TF_MINE=1
  talos_time_factor "$CORES" # one set already is kept ("already set")
fi
export TALOS_TEST_TIME_FACTOR
REFUSE_RC="" # 67 for the live-install fence's ALERT, which stops the gate even in a test step (scripts/gate/side-by-side.sh)
refuse() {
  say "REFUSED: $*"
  exit "${REFUSE_RC:-1}"
}

# ---- what changed --------------------------------------------------------------------------------------------------------
if [ -z "$BASE" ]; then
  BASE="$(git merge-base HEAD origin/main 2>/dev/null)" || BASE=""
fi
CHANGED=()
if [ "$FULL" = 0 ] && [ "$READERS" = 0 ]; then
  [ -n "$BASE" ] || refuse "no base to measure the change against (no origin/main?): pass --base <ref>, or --full"
  # committed since the base, plus anything changed in the working tree (the gate checks the files on disk). NUL-separated (-z):
  # without it git prints a name with a non-ASCII letter, a tab, a quote or a backslash as a quoted C string (and whether it does
  # for non-ASCII is the user's core.quotePath), which no rule below matches, so the file would be planned for nothing.
  # A name with a newline in it is refused: the plan and its second count read names a line at a time, so it would be planned
  # as two names that are neither of them (and a suite it needs left out), with both counts agreeing.
  while IFS= read -r -d '' f; do
    case "$f" in
      $'git-failed\n') refuse "git could not list the changed files (a bad --base, or git failed above): nothing runs on a partial list" ;;
      *$'\n'*) refuse "a changed file name holds a newline ($(printf '%s' "$f" | tr '\n' '?')): the gate cannot plan it; rename it" ;;
    esac
    [ -n "$f" ] && CHANGED+=("$f")
  done < <(
    {
      # a git that fails is said in the list itself (its exit is lost here): the loop above refuses that record
      git diff -z --name-only --no-renames "$BASE" HEAD || printf '\0git-failed\n\0'
      git diff -z --name-only --no-renames HEAD || printf '\0git-failed\n\0'
      git ls-files -z --others --exclude-standard || printf '\0git-failed\n\0'
    } | LC_ALL=C sort -zu
  )
fi

# The suites a change touches: VIT, the files for `vitest related` (the tests that import a changed file, and changed test
# files themselves, in every Vitest project), and BUN, the bridge test files (a changed bridge test runs itself). Anything else
# the bridge tests reach (any file under apps/bridge/, a deletion there, the protocol and the testkit, and the files outside it
# they read: see plan_suites) runs the whole bridge suite (BUN_ALL). Paths are kept in arrays, so a name with a space in it
# stays one path.
# The Vitest projects' folders (vitest.config.ts `projects`).
VITEST_ROOTS="packages/protocol packages/testkit packages/integrations apps/relay apps/web apps/mobile scripts"
VIT=() BUN=() VPROJ=() SWIFT=() SWIFT_PARSE=() VIT_ALL=0 BUN_ALL=0
FOLDER_HITS=() # for --plan: which folder-listing test was picked for which folder
PLAN_MAX=500   # a change of more files than this is not searched file by file: the suites of the areas it touches run (plan_areas)
UNSEARCHED=""  # why it was not, when so: the plan then cannot say what this change reaches, and gate-excuse.sh excuses nothing
# shellcheck source=scripts/gate/plan.sh
. "$GS/gate/plan.sh"
# which scripts tests are our own tools' and which the installer's and the kit's. A copy of the gate alone (its own tests) has no list.
GROUPS_OK=0
if [ -f "$GS/test-groups.sh" ] && [ -f "$GS/test-groups.txt" ]; then
  GROUPS_OK=1 TG_FILE="$GS/test-groups.txt"
  # shellcheck source=scripts/test-groups.sh
  . "$GS/test-groups.sh"
fi
# The tests that list a folder's files (readdirSync, a glob, git ls-files / ls-tree / write-tree) and name that folder as a path
# of its own ('kit', 'kit/scripts'). Found by grep, so a new folder-scanning test is picked up with no list to keep. Which
# folders count, for a changed file: any folder of its, its own included, two or more levels deep (apps/windows/distro,
# apps/windows), and of the top-level ones only those in WHOLE_FOLDERS, whose tests read them whole (kit-source hashes kit/).
# A top-level folder like apps or scripts never counts, its own file's folder included: tests name those to build paths, which
# says nothing about this file.
WHOLE_FOLDERS="kit"
LISTS_FILES='readdirSync|globSync|readdir\(|ls-files|ls-tree|write-tree'
LISTERS=""
# The tests that read a words or asset file (a doc, a markdown page, an image, a config the gate has no suite for): the ones
# that name it, by its path or by its file name in quotes, in the Vitest projects and the bridge. The gate plans them, so a
# docs-only change that breaks a test pinning that doc is caught at the push. A file no test names plans nothing. A changed test
# file, and install.sh, are read by name too (a doc test cites the titles of the tests it opens; bc69061a), though they are code.
READERS_POOL="" SCRIPT_TESTS="" BRIDGE_TESTS=""
# The guards over test files (the ci-requires guard walks apps/bridge/test): they import
# none of the files they read, so no list of importers finds them. Each says what it reads on a line of its own,
# `// gate-reads: <pattern>...` (case patterns: * and ? match / too, no [ ]), and a changed or deleted file that matches one
# runs that guard. Found by grep, like the folder readers: a new guard needs only its own line (a bridge test began to run
# tmux without its header, and main went red, 2026-11-14). The same line is how a test that reads a source, a doc or a whole
# folder gets planned for it: a test is not planned for a source file because it names it (memory/cli.ts is named by 66 tests),
# so any test that opens a file it does not import says so (real-file.test.ts walks apps/bridge/src, 90eda966). The core
# installer tests read install.sh, kit/ and scripts/ this way: any change there runs them (root-install, install-bughunt,
# uninstall-bughunt, kit-update; the other root-install* files are macOS-only or heavy, and CI's).
GUARDS=""
# --readers <file>...: "<test> <- <file>" for each test the plan runs because it names that file or reads it by a gate-reads
# pattern, and "the whole bridge suite <- <file>" for a file the bridge suite reads (plan_suites' own rules, not a copy). Nothing
# printed: no test reads them. gate-push.sh's rebase-clean pass asks it about the words files both sides changed.
if [ "$READERS" = 1 ]; then
  reader_pools
  # no test file found at all is a search that failed, never "nobody reads it"
  [ -n "$READERS_POOL" ] || { say "--readers: no test files found: who reads these cannot be told"; exit 2; }
  scan_readers "${READ_FILES[@]+"${READ_FILES[@]}"}"
  i=-1
  for f in "${READ_FILES[@]+"${READ_FILES[@]}"}"; do
    i=$((i + 1))
    lines_of "${R_NAMES[i]-}$(guards_reading "$f")"
    for t in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do printf '%s <- %s\n' "$t" "$f"; done
    ! reaches_bridge_suite "$f" || printf 'the whole bridge suite <- %s\n' "$f"
  done
  exit 0
fi

# The plan fails closed: after plan_suites, a second count of the same rules (node, its own code, from git and the files, not
# these loops) must come out the same, every list and flag, or the gate refuses. A plan the shell got wrong for any reason (bash
# 3.2 losing lists on a big change, 2026-11-13) refuses instead of running fewer tests. A change to plan_suites' rules is made
# in both; the gate's own tests run every --plan case through both. No node, an empty answer, anything but "ok": refused.
IFS= read -r -d '' PLAN_CHECK_JS < "$GS/gate/plan-check.cjs" || true

# --direct: planned like the full touched gate, checked by the second count, then cut down (direct_cut, below)
[ "$FULL$CHECKS_ONLY$LIGHT" = 000 ] || DIRECT=0
if [ "$DIRECT" = 1 ]; then
  wide="$(list_at_base scripts/gate-wide-inputs.txt | sed 's/.*/(&)/' | paste -sd'|' -)"
  prot="$(list_at_base docs/protected-paths.txt | sed 's#/*$##; s/\./\\./g; s#.*#(^&(/|$))#' | paste -sd'|' -)" # sign-in, keys, pairing, permissions
  [ -n "$wide" ] && [ -n "$prot" ] || refuse "scripts/gate-wide-inputs.txt or docs/protected-paths.txt is missing or empty at the base: what --direct may not judge is not known"
  hit="$(printf '%s\n' "${CHANGED[@]+"${CHANGED[@]}"}" | LC_ALL=C grep -iE -m1 -e "$wide|$prot|^scripts/(test-groups|live-fence)\.(sh|txt)$")"
  if [ -n "$hit" ]; then DIRECT=0 FAST=1; say "not the direct gate: $hit is the gate's own, build or test config, or on docs/protected-paths.txt"; fi
  if [ "${#CHANGED[@]}" -gt "$PLAN_MAX" ]; then DIRECT=0 FAST=1; say "not the direct gate: ${#CHANGED[@]} files changed, more than $PLAN_MAX"; fi
fi
# --fast asks; with --full or --checks-only it is not a fast gate (each says what it runs)
{ [ "$FULL" = 1 ] || [ "$CHECKS_ONLY" = 1 ]; } && FAST=0 # (inside the lock, a fast gate stays fast: the suites it chose run there)
[ "$LIGHT" = 1 ] && [ "$FULL" = 0 ] && [ "$CHECKS_ONLY" = 0 ] && FAST=1 # --light asks for the fast gate's scan of the bridge tests too (below), planned and second-counted with it
LIGHT_BUN_WAS_ALL=0
ASK_FAST="$FAST"
if [ "$FULL" = 1 ]; then
  VIT_ALL=1 BUN_ALL=1
  plan_swift_all # no changed list in --full: every Swift package is built
  [ ! -f apps/nyx/package.json ] || NYX=1 # no changed list either: nyx is always typechecked
elif [ "$CHECKS_ONLY" = 1 ]; then
  plan_nyx # all the checks use of a plan: no suite is run, so none is searched for
elif [ "${#CHANGED[@]}" -gt "$PLAN_MAX" ] && [ "$LIGHT" = 0 ]; then
  # a change this large runs the whole suites of the areas it touches, and only its files outside them are searched (the searches, and
  # the tests they would pick, grow with the change). --light keeps its small selection.
  [ "$FAST" = 0 ] || { FAST=0 FAST_WHY="${#CHANGED[@]} files changed, more than $PLAN_MAX"; }
  UNSEARCHED="is too large to tell which tests it reaches"
  if [ "$GROUPS_OK" = 1 ] && plan_areas; then
    say "${#CHANGED[@]} files changed, more than $PLAN_MAX: the whole suites of the areas it touches run (${VPROJ[*]}$([ "$BUN_ALL" = 0 ] || printf ' bridge')); the release run runs every suite"
  else
    say "${#CHANGED[@]} files changed, more than $PLAN_MAX: not searching for their tests, every suite runs as in --full"
    VIT_ALL=1 BUN_ALL=1 VIT=() BUN=() VPROJ=()
    # unlike --full: the plan would have run this step for a change that reaches the installer's test, so it is never left out
    [ ! -f scripts/root-install.test.ts ] || COREPACK=1
  fi
  plan_swift # it reads CHANGED alone, no search: the plan's own Swift lists, so a change with no Swift needs none
  [ ! -f apps/nyx/package.json ] || NYX=1
else
  plan_suites || refuse "planning the suites failed (exit $?): nothing runs on a plan that did not finish"
  LIGHT_BUN_WAS_ALL="$BUN_ALL" # (--light: fast_plan below clears it when its scan succeeds)
  [ "$FAST" = 0 ] || fast_plan
  plan_corepack
  plan_nyx
  plan_check "$ASK_FAST"
  plan_swift # outside the second count: it reads the same CHANGED list and nothing else
  [ "$DIRECT" = 0 ] || direct_cut
fi
if [ "$ASK_FAST" = 1 ] && [ "$LIGHT" = 0 ] && [ "$IN_LOCK" = 0 ]; then
  if [ "$FAST" = 1 ]; then
    FAST_LOCK_SAYS="no heavy lock"
    say "fast gate: of the bridge tests only the changed ones, their direct importers and their guards; $FAST_LOCK_SAYS (CI runs everything after the push)"
  else
    say "full gate, not the fast one: $FAST_WHY"
    [ "$PLAN" = 0 ] && declare -F fast_fallback_log >/dev/null && fast_fallback_log # one line for the evidence (gate-fast.sh)
  fi
fi
if [ "$CHECKS_ONLY" = 1 ]; then VIT=() BUN=() VPROJ=() SWIFT=() SWIFT_PARSE=() VIT_ALL=0 BUN_ALL=0 COREPACK=0; fi
# At most 7 Vitest workers, as in CI (Vitest's own knob; a value set outside wins): with one per core, tests with their own time limit
# went red under the load (12-23). --light has its own lower cap (below).
if [ "$LIGHT" = 0 ] && [ -z "${VITEST_MAX_WORKERS:-}" ] && [ "$CORES" -gt 7 ]; then export VITEST_MAX_WORKERS=7; fi
LN=() LW=() # --light's prefix and Vitest flags: niced, and its workers capped (below)
# --light: the related Vitest files (and the whole project of a deleted file: VPROJ stays) and nothing else (the plan above was made as for the planned gate, then cut down). Swift is
# a Mac's work: elsewhere it is skipped with a line, and the sdk tip is compiled later on a Mac.
if [ "$LIGHT" = 1 ]; then
  # The bridge tests it keeps are the affected ones, never the whole suite: a plan of the whole bridge suite (BUN_ALL) became, above
  # (fast_plan, asked for by --light like the fast gate and second-counted with it by plan_check), what the fast gate's scan selects
  # (the changed test files, the direct importers of a changed bridge file, the guards that read it); where that scan gave up
  # (FAST=0: data, a deleted file, a protected, gate-input or keep-out path, a selection over FAST_MAX) it is only the changed test
  # files. The whole suite is Gate B's, and a line says so, with the reason when the scan gave up.
  # (LIGHT_BUN_WAS_ALL: set where the plan is made)
  LIGHT_SCAN_OK="$FAST"
  BUN_ALL=0 FAST=0
  if [ "$LIGHT_BUN_WAS_ALL" = 1 ]; then
    if [ "$LIGHT_SCAN_OK" = 0 ]; then
      if [ "${#BUN[@]}" = 0 ]; then
        say "light gate: the whole bridge suite is planned for this change and the import scan gave up ($FAST_WHY): no changed bridge test file, so no bridge test runs here but the repo sweeps (bridge source changes only); the whole suite runs at Gate B"
      else
        say "light gate: the whole bridge suite is planned for this change and the import scan gave up ($FAST_WHY): only the changed bridge test files run here (and the repo sweeps for a bridge source change); the whole suite runs at Gate B"
      fi
    elif [ "${#BUN[@]}" = 0 ]; then
      say "light gate: the whole bridge suite is planned for this change; no bridge test file is affected, so none runs here but the repo sweeps (bridge source changes only); the whole suite runs at Gate B"
    else
      say "light gate: the whole bridge suite is planned for this change; only its ${#BUN[@]} affected bridge test files run here, the whole suite runs at Gate B"
    fi
  fi
  # The fixed repo sweeps (they read every file under apps/bridge/src and caught reds the light gate let through, 2026-12-05):
  # added whenever a bridge source file changes, a deleted one too. Paths relative to apps/bridge.
  LIGHT_SWEEP_TESTS=(test/worker-lifecycle/boundary.test.ts test/test-bridge-spawn.test.ts test/real-file.test.ts test/owner-words.test.ts test/sqlite-test-seam.test.ts)
  light_sweep=0
  for f in "${CHANGED[@]+"${CHANGED[@]}"}"; do
    case "$f" in apps/bridge/src/*) light_sweep=1 ;; esac
  done
  if [ "$light_sweep" = 1 ]; then
    light_bun=("${BUN[@]+"${BUN[@]}"}")
    for f in "${LIGHT_SWEEP_TESTS[@]}"; do
      if [ -f "apps/bridge/$f" ]; then light_bun+=("apps/bridge/$f"); else say "light gate: the repo sweep apps/bridge/$f is missing, left out"; fi
    done
    uniq_into BUN "${light_bun[@]+"${light_bun[@]}"}"
  fi
  VIT_ALL=0 BUN_ALL=0 COREPACK=0
  # It never takes the heavy lock (only the full suites and CI do): it runs niced, with at most CI_WORKERS Vitest workers (4 if unset)
  LW_N="${CI_WORKERS:-4}"
  case "$LW_N" in '' | *[!0-9]* | 0) LW_N=4 ;; esac
  LN=(nice -n 10) LW=("--maxWorkers=$LW_N")
  if [ "$(uname -s)" != Darwin ]; then
    SWIFT_WHAT_SKIPPED="$((${#SWIFT[@]} + ${#SWIFT_PARSE[@]}))" # said only when there was Swift to skip
    SWIFT=() SWIFT_PARSE=()
    [ "$IN_LOCK" = 1 ] || [ "$SWIFT_WHAT_SKIPPED" = 0 ] || say "light gate: Swift skipped, this machine is not a Mac; it is compiled later on a Mac on the sdk tip"
  fi
fi
# The bridge contract suite: every gate that runs suites runs it, --fast too, whatever changed (only the release run did, and the
# 0.1.49 one went red on it). Left out for --checks-only, --light, and a tree whose bridge has no test:contract script (the gate's
# own tests' made-up repos). Outside the second count: no changed file decides it.
CONTRACT=0
if [ "$CHECKS_ONLY$LIGHT$DIRECT" = 000 ] && grep -qs '"test:contract"[[:space:]]*:' apps/bridge/package.json; then CONTRACT=1; fi
BRIDGE_LOCK=0
if [ -f pnpm-lock.yaml ] || [ -f scripts/bridge.lock ]; then BRIDGE_LOCK=1; fi
NEED_BUN="$BRIDGE_LOCK"
{ [ "$BUN_ALL" = 1 ] || [ "${#BUN[@]}" -gt 0 ] || [ "$CONTRACT" = 1 ]; } && NEED_BUN=1

# The whole bridge suite on a small machine: about 5 minutes on the fast Macs, 30 or more on 2 cores. Say so, and the way out.
SMALL=0
[ "$CORES_RAW" -ge 1 ] 2>/dev/null && [ "$CORES_RAW" -le 4 ] && SMALL=1
# (not while landing someone's handoff: gate-push.sh sets GATE_LANDING_HANDOFF, and that work has nowhere else to go)
if [ "$BUN_ALL" = 1 ] && [ "$SMALL" = 1 ] && [ "$CHECKS_ONLY" = 0 ] && [ "$IN_LOCK" = 0 ] && [ -z "${GATE_LANDING_HANDOFF:-}" ]; then
  # the handoff branch is named after the machine's fleet name (TALOS_MACHINE), never its host name: a branch on origin must not
  # carry a person's name. Unset or unknown: the hint says so instead of naming the branch.
  if me="$(talos_machine 2>/dev/null)"; then
    say "the whole bridge suite runs for this change: about $((CORES <= 2 ? 30 : 15)) minutes or more on $CORES cores. To land it from a faster machine instead: git push origin HEAD:refs/heads/handoff/$me/<name>, then a machine with the private list runs scripts/gate.sh --push --from origin/handoff/$me/<name> (a change to the push path itself cannot be handed off)"
  else
    say "the whole bridge suite runs for this change: about $((CORES <= 2 ? 30 : 15)) minutes or more on $CORES cores. To land it from a faster machine, set TALOS_MACHINE to this machine's fleet name ($TALOS_FLEET) first: the handoff branch is named after it, never after the host"
  fi
fi

if [ "$PLAN" = 1 ]; then
  # one step per line; a suite's files follow it, one per line, indented by a tab
  if [ "$ASK_FAST" = 1 ] && [ "$LIGHT" = 0 ]; then if [ "$FAST" = 1 ]; then echo fast; else echo "full-gate: $FAST_WHY"; fi; fi
  [ "$DIRECT" = 0 ] || echo direct
  [ "$BRIDGE_LOCK" = 0 ] || echo bridge-lock
  echo typecheck
  [ "$NYX" = 0 ] || echo nyx-typecheck
  printf '%s\n' lint notices personal retries timing
  [ "$CHECKS_ONLY" = 0 ] || echo pre-land
  if [ "$VIT_ALL" = 1 ]; then echo vitest-all; elif [ "${#VIT[@]}" -gt 0 ]; then echo vitest; printf '\t%s\n' "${VIT[@]}"; fi
  if [ "$VIT_ALL" = 0 ] && [ "${#VPROJ[@]}" -gt 0 ]; then echo vitest-project; printf '\t%s\n' "${VPROJ[@]}"; fi
  [ "$COREPACK" = 0 ] || echo corepack-install
  # one step per package, its command indented below it (tests are built too: a Swift test file must compile)
  [ "${#SWIFT_PARSE[@]}" = 0 ] || { echo "swift parse (apps/mobile/ios/App)"; printf '\t%s\n' "${SWIFT_PARSE[@]}"; }
  for p in "${SWIFT[@]+"${SWIFT[@]}"}"; do printf 'swift build (%s)\n\tswift build --build-tests\n' "$p"; done
  if [ "$BUN_ALL" = 1 ]; then echo bun-all; elif [ "${#BUN[@]}" -gt 0 ]; then echo bun; printf '\t%s\n' "${BUN[@]}"; fi
  [ "$CONTRACT" = 0 ] || echo contract
  # why each folder-listing test is there (on stderr: stdout stays the plan)
  [ "${#FOLDER_HITS[@]}" = 0 ] || { echo "folder readers:"; printf '  %s\n' "${FOLDER_HITS[@]}" | LC_ALL=C sort -u; } >&2
  echo "time factor: $TALOS_TEST_TIME_FACTOR (test budgets x$TALOS_TEST_TIME_FACTOR; $TIME_FACTOR_WHY)" >&2
  exit 0
fi
# ---- can it run at all ---------------------------------------------------------------------------------------------------
# A change that touches Swift is built here (the "swift build" step below). A machine that cannot build it refuses, never skips (except --light off a Mac: see above).
if [ "$IN_LOCK" = 0 ] && [ "$((${#SWIFT[@]} + ${#SWIFT_PARSE[@]}))" -gt 0 ]; then
  SWIFT_WHAT="${SWIFT[*]-}"
  [ "${#SWIFT_PARSE[@]}" = 0 ] || SWIFT_WHAT="${SWIFT_WHAT:+$SWIFT_WHAT, }the Xcode app, apps/mobile/ios/App"
  [ "$(uname -s)" = Darwin ] || refuse "this change touches Swift ($SWIFT_WHAT) and this machine is not a Mac, so it cannot be built here: land it from a Mac"
  { command -v swift >/dev/null 2>&1 && command -v swiftc >/dev/null 2>&1; } || refuse "this change touches Swift ($SWIFT_WHAT) and swift is not installed on this machine: install the Xcode Command Line Tools (xcode-select --install), or land it from a Mac that has Swift"
fi
say "time factor $TALOS_TEST_TIME_FACTOR: every test budget x$TALOS_TEST_TIME_FACTOR on this machine ($TIME_FACTOR_WHY)"
[ "$IN_LOCK" = 0 ] && [ -f "$GS/tmp-sweep.sh" ] && bash "$GS/tmp-sweep.sh" # day-old test folders in $TMPDIR, once per gate
command -v node >/dev/null 2>&1 || refuse "no node on PATH: the gate cannot run, so the push cannot go"
# The repo's Node major (.nvmrc). Another major on PATH fails tests that look wrong (Node 26 refuses
# --experimental-transform-types: the sandbox tests exit 9). Where the right one is installed in a usual place (Homebrew's
# node@N, nvm) it goes first on PATH for this run; where it is not, one line says what to install.
if [ -f .nvmrc ]; then
  want="$(head -1 .nvmrc | sed 's/^v//; s/\..*//' | tr -dc '0-9')"
  have="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
  if [ -n "$want" ] && [ "$have" != "$want" ]; then
    found=""
    for d in "/opt/homebrew/opt/node@$want/bin" "/usr/local/opt/node@$want/bin" "${NVM_DIR:-$HOME/.nvm}"/versions/node/v"$want".*/bin; do
      [ -x "$d/node" ] || continue
      [ "$("$d/node" -p 'process.versions.node.split(".")[0]' 2>/dev/null)" = "$want" ] || continue
      found="$d"
      break
    done
    [ -n "$found" ] || refuse "this repo runs on Node $want (.nvmrc) and node on PATH is ${have:-unreadable}: install Node $want (brew install node@$want, or nvm install $want) or put it first on PATH"
    PATH="$found:$PATH"
    export PATH
    say "node $have on PATH: using Node $want from $found for this run (.nvmrc)"
  fi
fi
command -v pnpm >/dev/null 2>&1 || refuse "no pnpm on PATH: the gate cannot run"
[ -x node_modules/.bin/biome ] || refuse "no node_modules here: run pnpm install"
if [ -f node_modules/.modules.yaml ] && [ pnpm-lock.yaml -nt node_modules/.modules.yaml ] && ! cmp -s pnpm-lock.yaml node_modules/.pnpm/lock.yaml; then # newer, same content: only a rebase
  refuse "pnpm-lock.yaml is newer than node_modules: run pnpm install"
fi
[ "$NEED_BUN" = 0 ] || command -v bun >/dev/null 2>&1 || refuse "no bun on PATH: the bridge checks cannot run"
# Bun and the SQLite under bun:sqlite, named at the top of every run: a test can pass on one and fail on another (on macOS
# bun:sqlite is the system SQLite, older than the one other machines have). The repo's floor is Bun 1.4.4 (README, CI):
# an older one refuses whenever the bridge tests run.
BUN_FLOOR=1.4.4
# 0 when version $1 is at least $2 (numbers only: 1.4.4-canary.2 counts as 1.4.4)
version_at_least() {
  local a b i
  IFS=. read -r -a a <<<"${1%%[-+]*}"
  IFS=. read -r -a b <<<"$2"
  for i in 0 1 2; do
    [[ "${a[i]:-0}" =~ ^[0-9]+$ ]] || return 1
    [ "$((10#${a[i]:-0}))" -gt "$((10#${b[i]:-0}))" ] && return 0
    [ "$((10#${a[i]:-0}))" -lt "$((10#${b[i]:-0}))" ] && return 1
  done
  return 0
}
if command -v bun >/dev/null 2>&1; then
  bun_v="$(bun --version 2>/dev/null | head -1)"
  sqlite_v="$(twrap bun -e 'import { Database } from "bun:sqlite"; const d = new Database(":memory:"); console.log(d.query("select sqlite_version() as v").get().v); d.close()' 2>/dev/null | head -1)"
  say "bun ${bun_v:-unreadable}, SQLite ${sqlite_v:-unreadable} (bun:sqlite)"
  if [ "$NEED_BUN" = 1 ] && ! version_at_least "$bun_v" "$BUN_FLOOR"; then
    refuse "bun ${bun_v:-unreadable} is older than $BUN_FLOOR, the repo's floor: upgrade it (bun upgrade) or put a newer one first on PATH"
  fi
else
  say "no bun on PATH"
fi
step() { # step <name> <command...>: runs it, refuses on failure
  local name="$1" t
  shift
  t=$SECONDS
  say "$name ..."
  "$@" || {
    [ $? != 67 ] || REFUSE_RC=67
    refuse "$name failed (above)"
  }
  say "$name ok ($((SECONDS - t)) s)"
}

# ---- the record CI may reuse -----------------------------------------------------------------------------------------------
# The whole bridge suite that passed here on exactly this commit is written down, so the CI run of the same sha on this machine
# need not run it again (scripts/ci-local/jobs-check.sh, reuse_gate_step, which says every rule it is read by; docs/CI-LOCAL.md,
# "Reusing the gate's result"). Only a pass counts, and only a plain one: a step that failed, or went on by an excuse, writes nothing
# (and rec_begin first removes what an earlier run of this commit wrote, so a pass never outlives a later red of the same tree);
# neither does a work tree that is not exactly the commit (an edit, a file git does not know that a test could read, a file marked
# assume-unchanged or skip-worktree, a sparse checkout) or a commit that moved while the step ran. The step runs with CI=true, as in
# CI, where bun refuses a committed .only and a missing snapshot and the golden rewrite is refused, none of which the gate's lint
# catches; the record says ci=true and the CI side requires its own CI to be the same. A record is <cache>/gate-results/<sha>/<step>,
# key=value lines, "end" last (a record without it is partial). The knobs that change what a test does (TALOS_*, BUN_*, NODE_OPTIONS,
# TZ, the hostile flags) go in as env.<NAME>=<sha256 of the value>, never the value (it may be a secret); the CI side decides which of
# them may differ.
GATE_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
REC_BEFORE="" REC_EXCUSED0=0 REC_BUN_LOG=""
rec_cache() { printf '%s\n' "${TALOS_CI_CACHE:-${HOME:-}/.cache/talos-ci}"; }
rec_sha() { perl -MDigest::SHA=sha256_hex -e 'local $/; print sha256_hex(scalar(<STDIN>) // "")'; }
# "<HEAD sha> <its tree>" when the work tree is exactly that commit: nothing changed, nothing untracked that git does not ignore, no
# file git was told to leave out of its look (assume-unchanged, skip-worktree), no sparse checkout
rec_state() {
  local h t
  h="$(git rev-parse -q --verify HEAD 2>/dev/null)" && t="$(git rev-parse -q --verify 'HEAD^{tree}' 2>/dev/null)" || return 1
  [ -z "$(git status --porcelain --untracked-files=all 2>/dev/null)" ] || return 1
  [ "$(git config --get core.sparseCheckout 2>/dev/null)" != true ] || return 1
  [ -z "$(git ls-files -v 2>/dev/null | grep -m1 '^[a-zS]')" ] || return 1
  printf '%s %s\n' "$h" "$t"
}
rec_excused_bytes() { { [ -n "${GATE_EXCUSE_OUT:-}" ] && wc -c <"$GATE_EXCUSE_OUT" 2>/dev/null; } | tr -d ' ' | grep . || echo 0; }
# rec_begin <step>: before the step. What an earlier run of this commit wrote for it goes first: a pass that this run's failure, excuse
# or untidy tree would leave standing must not.
rec_begin() {
  local h d
  h="$(git rev-parse -q --verify HEAD 2>/dev/null)" && rm -f "$(rec_cache)/gate-results/$h/$1" "$(rec_cache)/gate-results/$h/$1.tmp"
  carry_drop "$1" # nor one that another commit with this tree wrote
  REC_BEFORE="$(rec_state)" || REC_BEFORE=""
  REC_EXCUSED0="$(rec_excused_bytes)"
  if [ "$1" = bun-all ] && [ -n "$REC_BEFORE" ]; then
    # carry_hit compares rec_fields across commits of one tree. Keep the proof with that tree, like carry_drop.
    d="$(rec_cache)/gate-results/${REC_BEFORE##* }"
    # logs no record may name any more (a day at most), and those a red run left: only a Mac that runs CI sweeps the folder
    find "${d%/*}" -mindepth 2 -maxdepth 2 -type f -name 'bun-all.*' -mtime +2 -delete 2>/dev/null
    REC_BUN_LOG="$(umask 077; mkdir -p "$d" && [ ! -L "${d%/*}" ] && [ ! -L "$d" ] && mktemp "$d/bun-all.XXXXXX")" || REC_BUN_LOG=""
  fi
}
rec_factor() { # the factor as the tests read it: a number of at least 1, else 1 (vitest.config.ts, test-parallel.ts)
  awk -v n="${TALOS_TEST_TIME_FACTOR:-}" 'BEGIN { print (n ~ /^[0-9]+(\.[0-9]+)?$/ && n + 0 >= 1) ? n + 0 : 1 }'
}
rec_ver() { "$@" 2>/dev/null | head -1 | tr -d '\r' | grep . || echo none; }
# rec_fields <step> <cmd> <sha> <tree>: the lines of a record of that pass, made now
rec_fields() {
  local slots v log sum
  slots="${TALOS_HEAVY_SLOTS:-$(head -1 "$(rec_cache)/heavy-slots" 2>/dev/null)}"
  echo "talos-gate-result v1"
  echo "step=$1"
  echo "cmd=$2"
  echo "sha=$3"
  echo "tree=$4"
  echo "gate=$GATE_ID"
  echo "at=$(date +%s)"
  echo "machine=$(hostname -s 2>/dev/null)"
  echo "uid=$(id -u)"
  echo "ci=true" # the step ran with CI=true (its env CI=true)
  echo "time_factor=$(rec_factor)"
  echo "heavy_slots=${slots//[!0-9]/}"
  echo "bun=$(bun --version 2>/dev/null | head -1 | tr -d ' \r' | grep . || echo none)"
  echo "tool.node=$(rec_ver node --version)"
  echo "tool.pnpm=$(rec_ver twrap pnpm --version)"
  echo "tool.vitest=$(rec_ver sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' node_modules/vitest/package.json)"
  echo "tool.swift=$(rec_ver swift --version)"
  echo "tool.tmux=$(rec_ver tmux -V)"
  echo "tool.os=$({ sw_vers -productVersion && sw_vers -buildVersion || uname -sr; } 2>/dev/null | tr '\n' ' ')"
  if [ "$1" = bun-all ]; then
    log="$(rec_cache)/gate-results/$4/bun-all.log"
    [ -f "$log" ] && [ ! -L "$log" ] && [ -s "$log" ] && sum="$(rec_sha < "$log")" || return 1
    echo "tool.python3=$(rec_ver python3 --version)"
    echo "result=pass"
    echo "warned=0"
    echo "log=$log"
    echo "log_sha=$sum"
  fi
  for v in $(compgen -e | LC_ALL=C sort); do
    case "$v" in TALOS_* | BUN_* | NODE_OPTIONS | TZ | CI_HOSTILE | CI_NIGHTLY) printf 'env.%s=%s\n' "$v" "$(printf '%s' "${!v}" | rec_sha)" ;; esac
  done
  echo "end"
}
# rec_end <step> <the command the step ran, without its env>: after the step passed
rec_end() {
  local id="$1" cmd="$2" dir sha tree cache for_="for CI"
  [ "$id" = bun-all ] || for_="for a later gate" # CI reads the bridge suite's record alone
  cache="$(rec_cache)"
  [ -n "${HOME:-}" ] || return 0
  [ -n "$REC_BEFORE" ] || { say "not recorded $for_ ($id): the work tree is not exactly the commit (a change, an untracked or assume-unchanged file, a sparse checkout)"; return 0; }
  [ "$(rec_state)" = "$REC_BEFORE" ] || { say "not recorded $for_ ($id): the commit or the work tree changed while the step ran"; return 0; }
  [ "$(rec_excused_bytes)" = "$REC_EXCUSED0" ] || { say "not recorded $for_ ($id): the step passed with an excused failure"; return 0; }
  sha="${REC_BEFORE%% *}" tree="${REC_BEFORE##* }"
  dir="$cache/gate-results/$sha"
  (
    umask 077
    mkdir -p "$dir" || exit 1
    [ ! -L "$cache/gate-results" ] && [ ! -L "$dir" ] || exit 1
    if [ "$id" = bun-all ]; then
      [ -s "$REC_BUN_LOG" ] && mv -f "$REC_BUN_LOG" "$cache/gate-results/$tree/bun-all.log" || exit 1
    fi
    tmp="$(mktemp "$dir/$id.XXXXXX")" || exit 1 # a new file: never written through a link someone put there
    rec_fields "$id" "$cmd" "$sha" "$tree" >"$tmp" && mv -f "$tmp" "$dir/$id"
  ) && say "recorded $for_: $id at ${sha:0:7} (gate $GATE_ID)" || say "not recorded $for_ ($id): $dir could not be written"
}

# A test step red on a clean HEAD (side-by-side.sh, red) marks the commit: a full pass's result recorded for it counts no more,
# whatever a later try says (scripts/ci-local/record.sh, fp_red).
FP_RED_SHA=""
if [ -f "$GS/ci-local/record.sh" ] && st="$(rec_state)"; then FP_RED_SHA="${st%% *}"; fi
fp_gate_red() {
  [ -n "$FP_RED_SHA" ] || return 0
  (. "$GS/ci-local/record.sh" && CACHE="$(rec_cache)" SHA="$FP_RED_SHA" && fp_mark_red) ||
    say "the red could not be marked on ${FP_RED_SHA:0:7}: take no full pass number for this commit"
}

# checks_stamp: after a passed --checks-only, the stamp for HEAD (scripts/gate/checks-stamp.sh): a tag at refs/checks-ok/<sha>, local.
# Only when the work tree is exactly the commit (rec_state) at the start and at the end of the steps, and no step was skipped; a stamp that cannot be written is said, never a failure
# of the checks that passed.
checks_stamp() {
  local st tip v
  [ -f "$GS/gate/checks-stamp.sh" ] || return 0
  [ -z "$STAMP_SKIPPED" ] || { say "no checks-only stamp: a step was skipped above (${STAMP_SKIPPED# })"; return 0; }
  # the base the range checks measured against must be a commit strictly behind HEAD: with HEAD itself, or a commit that is not an
  # ancestor (a sibling branch), the range is empty or wrong and the stamp, which does not record the base, would claim it checked the change
  local bsha hsha
  bsha="$(git rev-parse --verify -q "${BASE}^{commit}" 2>/dev/null)" || bsha=""
  hsha="$(git rev-parse --verify -q HEAD 2>/dev/null)" || hsha=""
  if [ -z "$bsha" ] || [ "$bsha" = "$hsha" ]; then
    say "no READY stamp: the base is HEAD or not behind it, so the checks measured nothing; there is nothing past the base to stamp (commit the change first)"
    return 0
  fi
  if ! git merge-base --is-ancestor "$bsha" HEAD 2>/dev/null; then
    say "no READY stamp: the base is HEAD or not behind it, so the checks measured the wrong range; rebase onto the base, or run with the default base"
    return 0
  fi
  st="$(rec_state)" || { say "no checks-only stamp: the work tree is not exactly the commit (a change, or an untracked file git does not ignore)"; return 0; }
  # the commit and tree it was at when the steps began: a commit made, or a file changed, while they ran is not what they checked
  [ "$st" = "$STAMP_BEFORE" ] || { say "no checks-only stamp: the commit or the work tree changed while the checks ran"; return 0; }
  tip="${st%% *}"
  if v="$(bash "$GS/gate/checks-stamp.sh" version)" && bash "$GS/gate/checks-stamp.sh" write "$tip" "$v" >/dev/null; then
    say "checks-only stamp for ${tip:0:7} (gate $v): to send it with the ready branch: git push origin HEAD:refs/heads/ready/<machine>/<name> refs/checks-ok/$tip:refs/checks-ok/$tip"
  else
    say "no checks-only stamp: it could not be written"
  fi
}

# swift_build <package folder>: swift build --build-tests there, then swift test --skip-build with the same flags (a test that
# compiles can still fail), each in a process group of its own with a time limit (GATE_SWIFT_LIMIT seconds, 900 x the time
# factor; the test run has the same limit), under the machine's desktop mutex like the Mac app's Swift test script. The Mac app runs its Core tests only (CI runs
# its Integration and GUI tests), at test.sh's parallel width; every other package runs all its tests. A run that ran no test
# fails: swift test exits 0 when a filter matches nothing. Without Xcode the Command Line Tools keep Testing.framework outside
# the default search path: the same flags as test.sh.
swift_build() {
  local p="$1" lim="${GATE_SWIFT_LIMIT:-}" top="$PWD" F=/Library/Developer/CommandLineTools/Library/Developer/Frameworks rc out
  local flags=() only=()
  # A limit is a positive whole number; anything else (empty, text, 0, 00) takes the fallback, since alarm 0 would mean no limit.
  case "$lim" in '' | *[!0-9]*) lim=0 ;; esac
  [ "$((10#$lim))" -gt 0 ] && lim=$((10#$lim)) || lim=$((900 * TALOS_TEST_TIME_FACTOR))
  if ! xcodebuild -version >/dev/null 2>&1 && [ -d "$F" ]; then
    flags=(-Xswiftc -F -Xswiftc "$F" -Xlinker -F -Xlinker "$F" -Xlinker -rpath -Xlinker "$F")
  fi
  # One hold for the build AND the tests: the machine's desktop mutex, which takes the gates' turn once (heavy-lock.sh desktop; a CI run
  # waits for it, and it for a CI run). This function runs again inside the hold, where `held desktop` is true.
  # The hold is over before the gate's own heavy-lock hold starts, so the two never wait for each other.
  if [ -f "$GS/heavy-lock.sh" ] && ! bash "$GS/heavy-lock.sh" held desktop; then
    # the exports live in a subshell: in the gate's own shell they would hand `say` to every later step's children,
    # shadowing a real or stand-in say on PATH
    (
      export GS TALOS_TEST_TIME_FACTOR
      export -f swift_build swift_limited say
      bash "$GS/heavy-lock.sh" desktop "gate swift build ($p)" -- bash -c '[ ! -f "$GS/live-fence.sh" ] || . "$GS/live-fence.sh"; swift_build "$1"' swift_build "$p"
    )
    return $?
  fi
  swift_limited "$p" "$lim" swift build --build-tests "${flags[@]+"${flags[@]}"}"
  rc=$?
  [ "$rc" != 142 ] || say "the swift build of $p was stopped after $lim s (GATE_SWIFT_LIMIT)"
  [ "$rc" = 0 ] || return $rc
  [ "$p" != apps/desktop ] || only=(--filter TalosDesktopCoreTests)
  out="$(mktemp "${TMPDIR:-/tmp}/gate-swift-test-XXXXXX")" || { say "no temp file for the output of the swift tests of $p"; return 1; }
  (
    # the Mac app's Swift test script says why: two fewer tests at once than the cores, or finished terminals keep their ptys
    if [ "$p" = apps/desktop ] && [ -z "${SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH:-}" ]; then
      cores="$(sysctl -n hw.activecpu 2>/dev/null || echo 3)"
      export SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH="$((cores > 2 ? cores - 2 : 1))"
    fi
    if declare -F live_fence_run >/dev/null; then live_fence_run swift_limited "$p" "$lim" swift test --skip-build "${flags[@]+"${flags[@]}"}" "${only[@]+"${only[@]}"}"; exit $?; fi
    swift_limited "$p" "$lim" swift test --skip-build "${flags[@]+"${flags[@]}"}" "${only[@]+"${only[@]}"}"
  ) 2>&1 | tee "$out" >&2
  rc=${PIPESTATUS[0]}
  [ "$rc" != 142 ] || say "the swift tests of $p were stopped after $lim s (GATE_SWIFT_LIMIT)"
  # swift-testing's count, or XCTest's (an XCTest package also prints "Test run with 0 tests")
  if [ "$rc" = 0 ] && ! grep -qE 'Test run with [1-9]|Executed [1-9][0-9]* tests?' "$out"; then
    say "the swift tests of $p ran no test (no \"Test run with N tests\" or \"Executed N tests\" above 0 in the output)"
    rc=1
  fi
  rm -f "$out"
  return "$rc"
}
# swift_limited <folder> <seconds> <cmd...>: cmd in that folder, its whole process group stopped at the limit
swift_limited() {
  local dir="$1" secs="$2"
  shift 2
  # The standard group limiter (scripts/gate/group-run.pl): at the limit it asks the group to stop and kills it as soon as it is gone.
  # The inline limiter this replaced slept 5 s after its TERM whatever the group did, so every stopped run took the limit + 5 s.
  (cd "$dir" && perl "$GS/gate/group-run.pl" "$secs" "$@")
}

# swift_parse: swiftc -parse on each file of SWIFT_PARSE (the Xcode app's changed files); every one is tried, any failure fails
swift_parse() {
  local f rc=0
  for f in "${SWIFT_PARSE[@]}"; do swiftc -parse "$f" || rc=1; done
  return $rc
}

nyx_typecheck() { # reinstalls apps/nyx's packages unless the lock is the one a finished install used (a stamp written after npm ci), then typechecks
  local stamp=apps/nyx/node_modules/.talos-lock-cksum want
  want="$(cksum < apps/nyx/package-lock.json)" || return 1
  if [ ! -f "$stamp" ] || [ "$(cat "$stamp")" != "$want" ]; then
    rm -f "$stamp"
    npm ci --prefix apps/nyx --no-audit --no-fund --ignore-scripts || return 1
    printf '%s\n' "$want" > "$stamp"
  fi
  npm run typecheck --prefix apps/nyx
}
# shellcheck source=scripts/gate/side-by-side.sh
. "$GS/gate/side-by-side.sh" # (after --plan's exit: only a run has steps)
# shellcheck source=scripts/gate/carry.sh
. "$GS/gate/carry.sh"
personal_step() { red step personal env CHECK_EXTRA_RULES="$EXTRA" bash "$GS/check-no-personal.sh"; }
# when this gate began, for the run under the heavy lock too: only a record older than this is carried (carry.sh)
[ "$IN_LOCK" = 1 ] || export GATE_STARTED="$(date +%s)"
# The test-line limit. A hand-run --checks-only only warns about it (the number is set at the landing, not by the builder); every
# gate a push can follow refuses, the two that are --checks-only too: gate-push.sh and pre-push.sh set GATE_TEST_LINES=refuse.
lines_check() {
  local out rc=0
  out="$(bash "$GS/test-lines.sh" --check "$BASE" 2>&1)" || rc=$?
  if [ "$rc" = 3 ] && [ "$CHECKS_ONLY" = 1 ] && [ "${GATE_TEST_LINES:-}" != refuse ]; then
    say "warning, ${out%%. Delete*}: not refused here, the landing sets the number"
    return 0
  fi
  [ -z "$out" ] || printf '%s\n' "$out" >&2
  return "$rc"
}
# ---- a full pass of exactly this commit stands in for the push's test steps -------------------------------------------------
# A hand-run full pass (scripts/full-pass.sh) records each green job (scripts/ci-local/record.sh, which holds every rule a record
# is read by). In the gate of a push (gate-push.sh; never --full or --light), with the tree exactly the commit: the check job's
# record answers the contract suite, the bridge suite and every Vitest test a release run takes, the desktop job's record the
# Swift build of apps/desktop, and the mobile job's record the iPhone packages it tests (fp_phone). The tests a release run leaves
# out (our own tools', and most of the installer's and the kit's) still run here, and every check above and below this block runs
# as ever. A rebase onto a new main is another commit: no record.
FP_CHECK="" FP_DESKTOP="" FP_MOBILE="" FP_CORE=0 FP_LEFT=() FP_COVERED="" FP_REL=()
fp_phone() { # the packages the mobile job runs swift test in (mobile_swift_steps in scripts/ci-local/jobs-swift.sh)
  case "$1" in apps/mobile/ios/BridgeGuard | apps/mobile/ios/TalosAudioCore | apps/mobile/ios/TalosCrashCore | apps/mobile/ios/TalosPushCore \
    | apps/mobile/ios/TalosRelayCore | apps/mobile/ios/TalosShareCore) ;; *) return 1 ;; esac
}
fp_gate_record() { # fp_gate_record <job> <what it stands for>: 0 with FP_SAYS when the record answers
  local CACHE SHA RUN_BUN T_SLOT REUSE_CI=true LATEST=0 REUSE_TEXT REUSE_AT log
  local text="FP_TEXT_$1" # what the number was checked over (fp_gate); "none": no record then, so one that appears now is not read
  CACHE="$(rec_cache)" SHA="${st%% *}" T_SLOT="$GATE_STARTED"
  RUN_BUN="$(bun --version 2>/dev/null | tr -d ' \r\n' | grep . || echo none)"
  fp_read "$CACHE/gate-results/$SHA/job-$1" "$1" "$(fp_scripts "$(dirname "$GS")")" "$2" "${!text:-none}" >&2 || return 1
  fp_log_ok || { say "not reusing the full pass's result for job-$1: the log it names is gone or changed"; return 1; }
  log="$(reuse_val log)"
  FP_SAYS="answered by the full pass at $(reuse_time "$REUSE_AT") (${log##*/}), not run now"
}
# The records are taken only with the number the full pass printed, as in a release run; without it, or with another, every suite runs
fp_gate() {
  local st CACHE SHA f p CI_PASS_NUMBER="$FP_NUMBER" # local and not exported: for fp_number_check alone
  [ "$FP_PUSH" = 1 ] && [ "$FULL$LIGHT$CHECKS_ONLY" = 000 ] && [ -z "${GATE_FULL:-}${CI:-}${CI_NIGHTLY:-}${GATE_TEST_WRAP:-}" ] || return 0
  [ "${CI_REUSE:-1}" = 1 ] && [ ! -e "$(rec_cache)/reuse-off" ] && [ -f "$GS/ci-local/record.sh" ] || return 0
  st="$(rec_state)" || return 0
  CACHE="$(rec_cache)" SHA="${st%% *}"
  [ "$IN_LOCK" = 0 ] || [ -n "$FP_NUMBER" ] || return 0 # none, or refused: the run outside has said why
  if [ ! -d "$CACHE/gate-results/$SHA" ]; then
    [ -z "$FP_NUMBER" ] || say "not reusing the full pass's results: no records of this commit here"
    FP_NUMBER=""
    return 0
  fi
  # shellcheck source=scripts/ci-local/record.sh
  . "$GS/ci-local/record.sh"
  ! fp_red || { say "not reusing the full pass's results: a job of this commit failed here before"; FP_NUMBER=""; return 0; }
  fp_number_check
  [ -z "$FP_WHY" ] || { say "not reusing the full pass's results: $FP_WHY"; FP_NUMBER=""; return 0; }
  if [ "$CONTRACT$VIT_ALL$BUN_ALL${#VIT[@]}${#BUN[@]}${#VPROJ[@]}" != 000000 ] && fp_gate_record check "the test steps"; then FP_CHECK="$FP_SAYS"; fi
  for p in "${SWIFT[@]+"${SWIFT[@]}"}"; do
    [ "$p" != apps/desktop ] || ! fp_gate_record desktop "the Swift build" || FP_DESKTOP="$FP_SAYS"
    [ -n "$FP_MOBILE" ] || ! fp_phone "$p" || ! fp_gate_record mobile "the Swift builds of the iPhone packages" || FP_MOBILE="$FP_SAYS"
  done
}
# fp_answer: what the records answer is taken out of the plan; what a release run leaves out stays in it
fp_answer() {
  local p f kept=()
  for p in "${SWIFT[@]+"${SWIFT[@]}"}"; do
    if [ "$p" = apps/desktop ] && [ -n "$FP_DESKTOP" ]; then say "swift build ($p) $FP_DESKTOP"
    elif [ -n "$FP_MOBILE" ] && fp_phone "$p"; then say "swift build ($p) $FP_MOBILE"
    else kept+=("$p"); fi
  done
  SWIFT=("${kept[@]+"${kept[@]}"}")
  kept=()
  [ -n "$FP_CHECK" ] || return 0
  [ "$CONTRACT" = 0 ] || say "tests (the bridge contract suite) $FP_CHECK"
  [ "$BUN_ALL${#BUN[@]}" = 00 ] || say "tests (the bridge tests) $FP_CHECK"
  [ "${#VPROJ[@]}" = 0 ] || say "tests (whole Vitest project: ${VPROJ[*]}) $FP_CHECK"
  [ "$VIT_ALL${#VIT[@]}" = 00 ] || say "tests (Vitest, all a release run takes) $FP_CHECK"
  if [ "$GROUPS_OK" = 1 ] && [ "$VIT_ALL${#VIT[@]}" != 00 ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      # TALOS_KIT_ONLY: a release run takes only part of the file that reads it
      if { tg_in tool "${f#scripts/}" || { tg_in kit "${f#scripts/}" && ! tg_in kit-core "${f#scripts/}"; }; } || grep -q TALOS_KIT_ONLY "$f"; then FP_LEFT+=("$f")
      else FP_COVERED="${FP_COVERED:+$FP_COVERED,}**/${f#scripts/}"; fi
    done <<<"$(find scripts \( -name node_modules -prune \) -o -name '*.test.ts' -type f -print | LC_ALL=C sort)"
    if [ "${#FP_LEFT[@]}" -gt 0 ]; then
      if [ "$VIT_ALL" = 1 ]; then FP_REL=(run)
      elif [ "$DIRECT" = 0 ]; then FP_REL=(related --run --passWithNoTests "${VIT[@]}")
      else
        kept=()
        for f in "${VIT[@]}"; do for p in "${FP_LEFT[@]}"; do [ "$f" != "$p" ] || kept+=("$f"); done; done
        [ "${#kept[@]}" = 0 ] || FP_REL=(run "${kept[@]}")
      fi
    fi
  fi
  CONTRACT=0 BUN_ALL=0 VIT_ALL=0 BUN=() VIT=() VPROJ=()
  FP_CORE="$COREPACK" # the corepack tests a release run leaves out still want the heavy lock when they are all that is left
}
[ "${HEAVY_LOCK_PUSH:-}" != 1 ] || FP_PUSH=1 # heavy-lock.sh unsets it before the run inside, which gets --push-gate
fp_gate
fp_answer
STAMP_BEFORE="" STAMP_SKIPPED="" # the state the steps start from, and what was skipped (checks_stamp)
if [ "$IN_LOCK" = 0 ]; then
  STAMP_BEFORE="$(rec_state)" || STAMP_BEFORE=""
  [ "$BRIDGE_LOCK" = 0 ] || step bridge-lock twrap bun --no-env-file "$GS/gate/bridge-lock.ts"
  step typecheck twrap pnpm -s typecheck
  # apps/nyx is its own npm package (own tsconfig), so `pnpm typecheck` never sees it; typecheck it when the change touches it (GATE-NYX-TC)
  [ "$NYX" = 0 ] || step "nyx typecheck" nyx_typecheck
  step lint twrap node_modules/.bin/biome check .
  # the notices are read from the built web bundle (dist is gitignored, and a stale one hides a bumped dependency), so it builds first
  step notices twrap sh -c 'pnpm -s --filter @talos-app/web build >/dev/null && pnpm -s notices:check'

  # The private list lives in the main checkout (gitignored), so a worktree uses that one.
  EXTRA="${CHECK_EXTRA_RULES:-}"
  common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" && main="$(dirname "$common")" || main=""
  if [ ! -f scripts/personal-denylist.txt ] && [ -n "$main" ] && [ -f "$main/scripts/personal-denylist.txt" ]; then
    EXTRA="${EXTRA:+$EXTRA:}$main/scripts/personal-denylist.txt"
  fi
  if [ ! -f scripts/personal-denylist.txt ] && [ "${EXTRA#*personal-denylist.txt}" = "$EXTRA" ]; then
    say "no private list (scripts/personal-denylist.txt) here or in the main checkout: only the generic personal-data rules run"
  fi
  # the fast gate scans this change (its files and commit messages, base..HEAD: gate-fast.sh), the full gate the whole tree
  if [ "$FAST" = 1 ]; then step "personal (this change only: its files and commit messages)" fast_personal "$EXTRA"
  elif [ "${#SWIFT[@]}" = 0 ]; then step personal env CHECK_EXTRA_RULES="$EXTRA" bash "$GS/check-no-personal.sh"; fi # else: beside the Swift build, below
  # no provider token shape (a push-protection block on the public repo is caught here first; scripts/check-token-shapes.sh): the fast
  # gate reads the lines this change adds (--base, the base the personal step uses), the full gate and --checks-only every tracked file
  if [ "$FAST" = 1 ] && [ -n "$BASE" ]; then step "tokens (this change only: the lines it adds)" bash "$GS/check-token-shapes.sh" --base "$BASE"
  else step tokens bash "$GS/check-token-shapes.sh"; fi
  # no test retry anywhere: configs, commands, test files (scripts/ci-no-retries.test.ts)
  step retries twrap pnpm exec vitest run --project scripts scripts/ci-no-retries.test.ts
  # a literal wait, or waits that outrun the test's timeout, on the lines this change adds or changes (old code blocks nobody)
  if [ -n "$BASE" ]; then step timing twrap pnpm -s timing-lint --changed "$BASE"; else say "timing: no base to diff against, skipped"; STAMP_SKIPPED="$STAMP_SKIPPED timing"; fi
  # the land broker's own cheap pre-land tests (scripts/land-broker.sh, PRE_DEFAULT: the same three files, and a test keeps the two lists equal)
  # Only in --checks-only: the other modes run these files as tests of their own (--full runs every project), and the broker runs them again
  if [ "$CHECKS_ONLY" = 1 ]; then
    PRE_LAND=()
    for f in tmp-sweep setup-docs-public pane-strings; do
      [ -f "scripts/$f.test.ts" ] || refuse "pre-land: scripts/$f.test.ts is missing (the land broker runs it, so checks-only must)"
      PRE_LAND+=("scripts/$f.test.ts")
    done
    step pre-land twrap pnpm exec vitest run --project scripts "${PRE_LAND[@]}"
  fi
  # the total of test lines may only go down (scripts/test-lines.txt); a tree that never had the check has neither file
  if [ -f "$GS/test-lines.sh" ] && { [ -f scripts/test-lines.txt ] || git cat-file -e "${BASE:-HEAD}:scripts/test-lines.txt" 2>/dev/null; }; then
    step "test lines" lines_check
  fi
  # how many tests this change adds or removes, one line (information only: never refuses, and a counter that breaks says nothing)
  if [ -n "$BASE" ] && [ -f scripts/test-delta.ts ]; then td="$(twrap node scripts/test-delta.ts --base "$BASE" 2>/dev/null | head -1)"; [ -z "$td" ] || say "$td"; fi
  # a file that loses its executable bit without a commit saying so (edits over \\wsl$ did, twice: scripts/gate/exec-bits.sh)
  if [ -n "$BASE" ]; then step "exec bits" bash "$GS/gate/exec-bits.sh" "$BASE"; else STAMP_SKIPPED="$STAMP_SKIPPED exec bits"; fi
  # every Swift package the change touches must build, its tests too (the fast gate as well: nothing else here compiles Swift)
  # the Xcode app is not a package: its changed files get a syntax check, no build (cheap, and a parse error is what a build would say first)
  [ "${#SWIFT_PARSE[@]}" = 0 ] || step "swift parse (apps/mobile/ios/App)" swift_parse
  PERSONAL_PID=""
  if [ "$FAST" = 0 ] && [ "${#SWIFT[@]}" -gt 0 ]; then
    lane_start private-data personal_step
    PERSONAL_PID="$JOB_PID"
  fi
  for p in "${SWIFT[@]+"${SWIFT[@]}"}"; do red step "swift build ($p)" swift_build "$p"; done
  [ -z "$PERSONAL_PID" ] || lane_wait private-data "$PERSONAL_PID"
fi

# ---- the suites: under the machine's heavy lock ---------------------------------------------------------------------------
# The tests are the heavy part. They run under the lock CI's suites take (scripts/heavy-lock.sh, one per machine), so a gate never
# runs its tests beside CI's, and the light steps above stay outside it, as CI's do. One hold for all of them: this script runs
# again, suites only, inside the lock. Inside a holder already (a CI job), heavy-lock.sh passes straight through.
# The fast gate takes no lock: it runs a handful of test files beside whatever else runs, a few at a time (GATE_FAST_JOBS).
if [ "$LIGHT" = 1 ] || [ "$FAST" = 1 ]; then
  : # the suites run straight (a light run never takes the lock, whatever it plans), below
elif [ "$IN_LOCK" = 0 ] && [ "$CONTRACT$VIT_ALL$BUN_ALL${#VIT[@]}${#BUN[@]}${#VPROJ[@]}${#FP_REL[@]}$FP_CORE" != 00000000 ] && [ ! -f "$GS/heavy-lock.sh" ]; then
  say "no heavy-lock.sh here, suites run unlocked" # a copy of the gate alone (its own tests); the checkout always has it
elif [ "$IN_LOCK" = 0 ] && [ "$CONTRACT$VIT_ALL$BUN_ALL${#VIT[@]}${#BUN[@]}${#VPROJ[@]}${#FP_REL[@]}$FP_CORE" != 00000000 ]; then
  TF_PASS=() # the mark, on the inner command only (the factor above)
  [ "$TF_MINE" = 0 ] || TF_PASS=(env TALOS_TIME_FACTOR_SOURCE=gate)
  [ -z "$FP_NUMBER" ] || export CI_PASS_NUMBER="$FP_NUMBER" # for the run inside, which takes it out again at once
  job_start "" bash "$GS/heavy-lock.sh" run "gate ($(basename "$PWD"))" -- "${TF_PASS[@]+"${TF_PASS[@]}"}" bash "$GS/gate.sh" --in-heavy-lock $([ "$FP_PUSH" = 0 ] || echo --push-gate) "${ARGS[@]+"${ARGS[@]}"}"
  unset CI_PASS_NUMBER
  rc=0
  job_wait "$JOB_PID" || rc=$?
  if [ "$rc" = 75 ]; then
    for r in "${RED[@]+"${RED[@]}"}"; do say "REFUSED: $r"; done
    refuse "the tests could not get the heavy lock (scripts/heavy-lock.sh status shows who has it)"
  fi
  # 1: the run inside said which steps; anything else and it did not get to say
  [ "$rc" = 0 ] || [ "$rc" = 1 ] || red_add "the suites under the heavy lock did not finish (exit $rc)"
  if [ "$rc" != 0 ]; then
    verdict "$rc" # the Swift reds from out here, named again beside the inner run's own
    exit "$rc"
  fi
  verdict
  lanes_drop
  say "passed"
  exit 0
fi

# A project that runs whole (VPROJ) is left out of the related run and of --direct's file list, so no file runs twice. Not when
# excuses are asked (main is red): the related run is never excused, a whole project may be. The scripts project stays in: its
# whole run skips the tool and kit tests.
WHOLE=" " NOTP=()
if [ -z "${GATE_EXCUSE_MAIN:-}" ]; then
  for p in "${VPROJ[@]+"${VPROJ[@]}"}"; do
    [ "$p" = scripts ] || { WHOLE="$WHOLE$p " NOTP+=("--project=!$p"); }
  done
fi
DVIT=() # --direct's files outside the whole projects
for f in "${VIT[@]+"${VIT[@]}"}"; do
  p="${f#*/}"
  case "$f" in apps/*/* | packages/*/*) case "$WHOLE" in *" ${p%%/*} "*) continue ;; esac ;; esac
  DVIT+=("$f")
done
# The whole projects (uses VSKIP). The web and protocol ones alone are recorded when green, and carried over for the same tree
# (scripts/gate/carry.sh): then only their files that always run fresh do.
VP_ID="vitest" VP_FLAGS=() VP_OURS=1
for p in "${VPROJ[@]+"${VPROJ[@]}"}"; do
  VP_ID="$VP_ID-$p" VP_FLAGS+=(--project "$p")
  case "$p" in web | protocol) ;; *) VP_OURS=0 ;; esac
done
[ "${#VPROJ[@]}" != 0 ] || VP_OURS=0
VP_CMD="vitest run ${VP_FLAGS[*]-}" VP_AT="" VP_FRESH=()
project_step() {
  local n x name="tests (whole Vitest project: ${VPROJ[*]})"
  if [ -n "$VP_AT" ]; then
    say "$name carried over from $VP_AT (same tree)"
    [ "${#VP_FRESH[@]}" != 0 ] || return 0
    n="${#RED[@]}" x="$(rec_excused_bytes)"
    red tstep "tests (${#VP_FRESH[@]} ${VPROJ[*]} files that are never carried over)" env CI=true pnpm exec vitest run "${VP_FLAGS[@]}" "${VP_FRESH[@]}"
    [ "${#RED[@]}" = "$n" ] && [ "$(rec_excused_bytes)" = "$x" ] || carry_drop "$VP_ID"
    return 0
  fi
  [ "$VP_OURS$LIGHT" != 10 ] || rec_begin "$VP_ID"
  n="${#RED[@]}"
  red tstep "$name" "${LN[@]+"${LN[@]}"}" "${VSKIP[@]}" pnpm exec vitest run "${LW[@]+"${LW[@]}"}" "${VP_FLAGS[@]}"
  [ "$VP_OURS$LIGHT" = 10 ] || return 0
  if [ "${#RED[@]}" = "$n" ]; then rec_end "$VP_ID" "$VP_CMD"; else carry_drop "$VP_ID"; fi
}
# CI=true, as CI runs them: under it Vitest refuses an obsolete snapshot (and writes no new one), which it lets pass without
vitest_steps() {
  [ "${#FP_REL[@]}" = 0 ] || red tstep "tests (the Vitest tests a release run leaves out)" env CI=true TALOS_VITEST_SKIP="$FP_COVERED" pnpm exec vitest "${FP_REL[@]}" --project scripts
  if [ "$VIT_ALL" = 1 ]; then
    red tstep "tests (every Vitest project)" env CI=true pnpm exec vitest run
  elif [ "$DIRECT" = 1 ]; then
    [ "${#DVIT[@]}" = 0 ] || red rstep "tests (${#DVIT[@]} Vitest files)" env CI=true pnpm exec vitest run "${DVIT[@]}"
  elif [ "${#VIT[@]}" -gt 0 ]; then
    # never excused: vitest related picks a test because it imports a changed file (through any module), so it is this change's
    red rstep "tests (vitest related)" "${LN[@]+"${LN[@]}"}" env CI=true pnpm exec vitest related --run "${LW[@]+"${LW[@]}"}" "${NOTP[@]+"${NOTP[@]}"}" "${VIT[@]}"
  fi
  if [ "$VIT_ALL" = 0 ] && [ "${#VPROJ[@]}" -gt 0 ]; then
    # shellcheck disable=SC2046
    # the scripts project (a change too large to search) goes without its tool and kit tests: those the change reaches are in the step above
    VSKIP=(env CI=true)
    case " ${VPROJ[*]} " in *" scripts "*) VSKIP=(env CI=true TALOS_VITEST_SKIP="$(tg_skip tool),$(tg_skip kit)") ;; esac
    project_step
  fi
  # the installer's core tests once more with a corepack pnpm first on PATH (scripts/corepack-install-tests.sh), as a Mac set up
  # by SETUP.md has it: a harness fault that only a corepack pnpm shows reached main (KIT-8, 05676ca3)
  # (a Mac's step, as in CI: elsewhere it is said to be skipped, so a Linux gate does not need corepack)
  if [ "$COREPACK" = 1 ]; then
    if [ "$(uname -s)" = Darwin ]; then red tstep "tests (the installer tests, a corepack pnpm first on PATH)" bash scripts/corepack-install-tests.sh
    else say "the installer tests with a corepack pnpm first on PATH: skipped, they run on a Mac only"; fi
  fi
}
contract_step() { # as the release run runs it (scripts/ci-local/jobs-check.sh, step_contract)
  [ "$CONTRACT" = 0 ] || red tstep "tests (the bridge contract suite)" env CI=true pnpm --filter @talos-app/bridge test:contract --retry=0
}
# The whole bridge suite in the two parts CI runs it in: its schedules tests wait 3 seconds on the real Chronos CLI, so they run
# alone; the rest may run beside Vitest. Together they are the files of one plain run, and only both green are recorded as that.
# Carried over (the same tree passed it), each part runs only its files that are never carried (CARRIED: the pass's time).
SCHEDULES=test/schedules/ BUN_SKIP=() SCHEDULES_OK=1 CARRIED="" CARRIED_SCHEDULES="" CARRIED_REST=""
rec_bun_cmd() { echo 'bun run scripts/test-parallel.ts'; } # the command a record of the whole bridge suite names
# What is carried over is decided here, before any test of this run starts, and held in this shell only: no test can write a
# record that is then read, or change the list of files that still run.
carry_plan() {
  local p d f at
  if [ "$BUN_ALL" = 1 ] && carry_hit bun-all "$(rec_bun_cmd)" && at="$CARRY_AT" && carry_fresh apps/bridge; then
    CARRIED="$at"
    CARRIED_SCHEDULES="$(printf '%s' "$CARRY_FRESH" | grep "^$SCHEDULES")"
    CARRIED_REST="$(printf '%s' "$CARRY_FRESH" | grep -v "^$SCHEDULES")"
    say "tests (the whole bridge suite) carried over from $CARRIED (same tree)"
  fi
  [ "$VIT_ALL" = 0 ] && [ "$VP_OURS" = 1 ] && carry_hit "$VP_ID" "$VP_CMD" || return 0
  at="$CARRY_AT"
  for p in "${VPROJ[@]}"; do
    d="packages/$p"
    [ "$p" != web ] || d=apps/web
    carry_fresh "$d" || { VP_FRESH=() && return 0; }
    lines_of "$CARRY_FRESH"
    for f in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do case "$f" in test/*) VP_FRESH+=("$d/$f") ;; esac; done
  done
  VP_AT="$at"
}
fresh_step() { # fresh_step <list> <name>: these bridge files; a red one (or an excused one) drops the record
  local n="${#RED[@]}" x
  [ -n "$1" ] || return 0
  x="$(rec_excused_bytes)"
  red tstep "$2" env CI=true bash -c 'cd apps/bridge && exec bun run scripts/test-parallel.ts --files /dev/stdin <<<"$0"' "$1"
  [ "${#RED[@]}" = "$n" ] && [ "$(rec_excused_bytes)" = "$x" ] || carry_drop bun-all
}
# Keep the two parts' output for CI. Always hand red the step's own exit (including a fence alert), even if tee failed.
bun_logged_step() {
  if [ ! -f "$REC_BUN_LOG" ]; then tstep "$@"; return; fi
  local codes
  tstep "$@" 2>&1 | tee -a "$REC_BUN_LOG" >&2
  codes=("${PIPESTATUS[@]}")
  [ "${codes[1]}" = 0 ] || rm -f "$REC_BUN_LOG"
  return "${codes[0]}"
}
schedules_step() {
  local n="${#RED[@]}"
  if [ -n "$CARRIED" ]; then
    fresh_step "$CARRIED_SCHEDULES" "tests (the bridge schedules tests that are never carried over, alone)"
    return 0
  fi
  [ -d "apps/bridge/$SCHEDULES" ] || return 0
  BUN_SKIP=(--skip "$SCHEDULES")
  red bun_logged_step "tests (the bridge schedules tests, alone)" env CI=true bash -c 'cd apps/bridge && exec bun run scripts/test-parallel.ts --only "$0"' "$SCHEDULES"
  [ "${#RED[@]}" = "$n" ] || SCHEDULES_OK=0
}
bridge_steps() {
  local n="${#RED[@]}"
  if [ -n "$CARRIED" ]; then
    fresh_step "$CARRIED_REST" "tests (the bridge files that are never carried over)"
    return 0
  fi
  red bun_logged_step "tests (the whole bridge suite)" env CI=true bash -c 'cd apps/bridge && exec bun run scripts/test-parallel.ts "$@"' bun-suite "${BUN_SKIP[@]+"${BUN_SKIP[@]}"}"
  if [ "${#RED[@]}" = "$n" ] && [ "$SCHEDULES_OK" = 1 ]; then
    rec_end bun-all "$(rec_bun_cmd)"
  fi
}
bun_file_steps() {
  if { [ "$FAST" = 1 ] || [ "$LIGHT" = 1 ]; } && [ "${#BUN[@]}" -gt 0 ]; then
    # one process per file, as CI runs them, and fewer at a time than the whole suite takes: no lock keeps CI's runs apart
    # (--light: the same, niced like its Vitest step, and it never takes the lock)
    FAST_JOBS="${GATE_FAST_JOBS:-$((DIRECT ? 6 : 2))}"
    case "$FAST_JOBS" in '' | *[!0-9]* | 0) FAST_JOBS=2 ;; esac
    FAST_LIST="$(mktemp "${TMPDIR:-/tmp}/gate-fast-XXXXXX")" || refuse "no temp file for the list of bridge test files"
    trap 'rm -f "$FAST_LIST"' EXIT
    printf '%s\n' "${BUN[@]#apps/bridge/}" >"$FAST_LIST"
    red tstep "tests (${#BUN[@]} bridge files, $FAST_JOBS at a time, $([ "$IN_LOCK" = 1 ] && echo 'under the heavy lock' || echo 'no heavy lock'))" \
      "${LN[@]+"${LN[@]}"}" bash -c 'cd apps/bridge && exec bun run scripts/test-parallel.ts --jobs "$0" --files "$1"' "$FAST_JOBS" "$FAST_LIST"
  elif [ "${#BUN[@]}" -gt 0 ]; then
    # the paths are relative to the repository; bun runs in apps/bridge
    red tstep "tests (bridge files)" bash -c 'cd apps/bridge && exec bun test --timeout=$((5000 * TALOS_TEST_TIME_FACTOR)) "${@#apps/bridge/}"' bun-tests "${BUN[@]}"
  fi
}
carry_plan
if [ "$BUN_ALL" = 1 ]; then
  contract_step
  [ -n "$CARRIED" ] || rec_begin bun-all
  schedules_step
  if [ "$VIT_ALL$COREPACK${#VIT[@]}${#VPROJ[@]}" = 0000 ]; then
    bridge_steps
  else
    lane_start vitest vitest_steps
    VITEST_PID="$JOB_PID"
    lane_start bridge bridge_steps
    BRIDGE_PID="$JOB_PID"
    lane_wait vitest "$VITEST_PID"
    lane_wait bridge "$BRIDGE_PID"
  fi
else
  vitest_steps
  bun_file_steps
  contract_step
fi
verdict # every red step, named
lanes_drop
[ "$IN_LOCK" = 1 ] && exit 0 # the run outside says passed
[ "$CHECKS_ONLY" = 0 ] || checks_stamp
[ -n "$FP_CHECK" ] || [ "$CONTRACT$VIT_ALL$BUN_ALL${#VIT[@]}${#BUN[@]}${#VPROJ[@]}" != 000000 ] || say "no test suite is touched by this change"
say "passed"
