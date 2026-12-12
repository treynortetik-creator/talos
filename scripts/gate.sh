#!/usr/bin/env bash
# The one gate every push goes through (the pre-push hook runs it; builders run it by hand before they push). It REFUSES on
# any failure, and when it cannot run at all: there is no "warning only" here, except the size cap (step 4). In this order, stopping at the first that fails:
#   1. typecheck  the whole workspace (pnpm typecheck: tsgo by default, TALOS_TYPECHECK=tsc for tsc; scripts/typecheck.mjs picks)
#   2. lint       biome check . (the whole tree)
#   2a. notices   builds the web bundle, then pnpm notices:check: THIRD_PARTY_NOTICES.md against what the bundle ships (CI's check job runs it too)
#   3. personal   check-no-personal on the working tree, with the maintainer's private list when this checkout or the main
#                 checkout of the repository has one (it says so when there is none)
#   4. size       the production file size budget (scripts/size-budget.test.ts). AGENTS.md past its limit, or a failed docs check in that step, refuses; a production
#                 file over 1,000 lines is a warning, one "size: warning: <path> is <n> lines (limit 1000)" line each, never a refusal
#   4b. retries   no test retry anywhere (scripts/ci-no-retries.test.ts: configs, commands, test files), refuses on any retry above 0
#   4a. timing    the timing lint over this change's added and changed test lines (scripts/timing-lint.ts --changed <base>): a literal
#                 wait or timeout not scaled by the time factor, a test whose waits outrun its timeout, or a skipped test that does not say why
#                 (no `// skip: <why>` on the line or the line before), refuses
#   4c. pre-land  (--checks-only only) the land broker's cheap pre-land tests (scripts/tmp-sweep.test.ts, setup-docs-public.test.ts, pane-strings.test.ts: the
#                 same three scripts/land-broker.sh runs, PRE_DEFAULT), so a branch that would be refused there is refused here first
#   4a'. test-delta  one line, information only: the test cases the change adds and removes (scripts/test-delta.ts), never refuses
#   4b. swift     "swift build (<package>)": swift build --build-tests, then swift test --skip-build (apps/desktop: its Core tests
#                 only), in each SwiftPM package a changed *.swift file or Package.swift / Package.resolved belongs to, and in
#                 apps/desktop for a path in scripts/ci-desktop-gate.sh's list, in the fast gate too. Not a Mac, or no swift: REFUSED (land it from a Mac), except --light off a Mac, which skips it
#   5. suites     the tests the change touches, from the changed paths against the base (see `plan_suites`), the e2e specs
#                 among them (Playwright, one worker); --full runs every Vitest project, the whole bridge suite and every e2e
#                 spec instead
# Usage: scripts/gate.sh [--full | --fast | --light] [--base <ref>] [--plan] [--checks-only]
#        scripts/gate.sh --push [--full] [<remote> [<branch>]]   the one way to push: rebase, gate, push, retry a race
#                 (gate-push.sh); it gates with --fast, or with the full gate when given --full
#   --base <ref>  what the change is measured against (default: the merge base with origin/main)
#   --plan        print what it would run and exit 0, running nothing (tests and a look before a long run)
#   --checks-only typecheck, lint, notices, personal, size, retries, timing and pre-land, no suites (gate-push.sh after a race whose new commits touch none of
#                 this change's tests; CI runs everything after the merge). Passed on a clean tree, it writes the checks-only stamp for
#                 HEAD (refs/checks-ok/<sha>, scripts/gate/checks-stamp.sh): the land broker refuses a ready ref with no stamp for its tip
#   --light       the checks, vitest related (niced, CI_WORKERS workers or 4, never the heavy lock) and the AFFECTED bridge bun test files (the changed ones, the direct importers of a changed bridge file, the guards that read it; niced, 2 at a time; a change that plans the whole bridge suite runs only those and says the whole suite runs at Gate B), plus a fixed list of repo-sweep bridge tests (LIGHT_SWEEP_TESTS) when apps/bridge/src changes; no e2e or browser specs, never the whole bridge suite, never the full gate. Swift is built where
#                 the change plans it on a Mac, and skipped (one line says so) elsewhere. The pre-push hook runs it for a push of
#                 refs/heads/sdk alone (scripts/pre-push.sh); a Mac builds the sdk tip later
#   --fast        the checks, vitest related, and of the bridge tests only the changed ones, the ones that import a changed
#                 file directly and the guards that read it (scripts/gate-fast.sh); no old-client step, and of the e2e specs only those with a
#                 `// gate-reads:` line that matches a changed file (under the heavy lock). Of the browser
#                 specs only the changed spec files themselves, each on every Playwright project that takes it (desktop, iphone,
#                 iphone-se), under the heavy lock; with no changed spec there is no browser step and no
#                 heavy lock. CI runs everything else after the push. A change on the keep-out list (scripts/gate-fast-keepout.txt) or
#                 one the import scan cannot follow runs the full gate instead, and says why. A change to only test files
#                 (*.test.ts, *.test.tsx, *.spec.ts, Swift Tests/) is fast too, wherever they are. Its personal step scans this change only (its files and commit messages, base..HEAD); the full gate, the whole tree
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
# GATE_GIT (set by the land broker): git is always this file, never whatever PATH finds first (a test may have planted one)
if [ -n "${GATE_GIT:-}" ]; then git() { "$GATE_GIT" "$@"; }; export -f git; fi
cd "$(git rev-parse --show-toplevel)" || exit 2
# Run from a hook, git hands over where this repository is (GIT_DIR and the like; in a linked worktree, always). The tests make
# git repos of their own, and with these set their git would read this one instead. The gate's own git finds the repository
# from the folder it is in.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES

[ "${1:-}" = --push ] && { shift; exec bash "$GS/gate-push.sh" "$@"; }
FULL=0 PLAN=0 CHECKS_ONLY=0 LIGHT=0 BASE="" IN_LOCK=0 OLD=0 COREPACK=0 FAST=0 READERS=0 READ_FILES=()
ARGS=("$@") # as given: the suites run again under the heavy lock with the same options (see the suites, below)
while [ $# -gt 0 ]; do
  case "$1" in
    --in-heavy-lock) IN_LOCK=1 ;; # internal: this run is the suites only, inside scripts/heavy-lock.sh
    --full) FULL=1 ;;
    --fast) FAST=1 ;;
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
      sed -n '2,31p' "$0"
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
# function (web_specs_run) is run as it is: it wraps the commands it starts itself.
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
refuse() {
  say "REFUSED: $*"
  exit 1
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
    case "$f" in *$'\n'*) refuse "a changed file name holds a newline ($(printf '%s' "$f" | tr '\n' '?')): the gate cannot plan it; rename it" ;; esac
    [ -n "$f" ] && CHANGED+=("$f")
  done < <(
    {
      git diff -z --name-only --no-renames "$BASE" HEAD
      git diff -z --name-only --no-renames HEAD
      git ls-files -z --others --exclude-standard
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
VIT=() BUN=() E2E=() E2E_MARKED=() VPROJ=() WEB=() WEBKIT=() SWIFT=() SWIFT_PARSE=() VIT_ALL=0 BUN_ALL=0 E2E_ALL=0 WEB_ALL=0
FOLDER_HITS=() # for --plan: which folder-listing test was picked for which folder
# shellcheck source=scripts/gate/plan.sh
. "$GS/gate/plan.sh"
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
READERS_POOL=""
# The guards over test files (the ci-requires guard walks apps/bridge/test; the spec lint reads every *.spec.ts): they import
# none of the files they read, so no list of importers finds them. Each says what it reads on a line of its own,
# `// gate-reads: <pattern>...` (case patterns: * and ? match / too, no [ ]), and a changed or deleted file that matches one
# runs that guard. Found by grep, like the folder readers: a new guard needs only its own line (a bridge test began to run
# tmux without its header, and main went red, 2026-11-14). The same line is how a test that reads a source, a doc or a whole
# folder gets planned for it: a test is not planned for a source file because it names it (memory/cli.ts is named by 66 tests),
# so any test that opens a file it does not import says so (real-file.test.ts walks apps/bridge/src, 90eda966). The core
# installer tests read install.sh, kit/ and scripts/ this way: any change there runs them (root-install, install-bughunt,
# uninstall-bughunt, kit-update; the other root-install* files are macOS-only or heavy, and CI's).
GUARDS=""
# The e2e specs (e2e/tests/**/*.spec.ts, Playwright) take the same line, and a spec that has one is run (in the e2e list, never in the
# Vitest or bridge ones) when a changed or deleted file matches it: a source change otherwise never pulls in the spec that drives it
# (e0229ae51 changed apps/bridge/src/schedules/ and turned CI's browser-e2e red at schedules.spec.ts, 2026-11-25). The fast gate keeps
# exactly these specs (E2E_MARKED), under the heavy lock. A mark names a narrow folder or file, never apps/bridge/src/*: a wide one
# would run the e2e specs on almost every push. Both counts (plan.sh, plan-check.cjs) plan it, and gate.test.ts checks each mark still
# matches a file.
E2E_GUARDS=""
# The web app's browser specs (apps/web/test/**/*.spec.ts, Playwright; CI's browser job runs all of them on three browsers):
# a change under apps/web/src/features/<x>/ runs apps/web/test/<x>/*.spec.ts, a changed spec runs itself, and a change to
# what every screen is built from (ui, lib, theme, the shell, the entry, the service worker, the build) runs this smoke
# set, a few specs over the main paths. On Chromium (the desktop project); the change's own
# specs also on WebKit (web_own_specs_for; the fast gate runs only the changed spec files, on every project: gate-fast.sh).
WEB_SMOKE="threads/threads.spec.ts threads/message-row.spec.ts composer/send-leaves-no-text.spec.ts home/home.spec.ts \
settings/settings-home.spec.ts session/session.spec.ts fake-mode.spec.ts"

# --readers <file>...: "<test> <- <file>" for each test the plan runs because it names that file or reads it by a gate-reads
# pattern, and "the whole bridge suite <- <file>" for a file the bridge suite reads (plan_suites' own rules, not a copy). Nothing
# printed: no test reads them. gate-push.sh's rebase-clean pass asks it about the words files both sides changed.
if [ "$READERS" = 1 ]; then
  reader_pools
  # no test file found at all is a search that failed, never "nobody reads it"
  [ -n "$READERS_POOL" ] || { say "--readers: no test files found: who reads these cannot be told"; exit 2; }
  for f in "${READ_FILES[@]+"${READ_FILES[@]}"}"; do
    lines_of "$(file_readers "$f"; guards_reading "$f")"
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

# --fast asks; with --full or --checks-only it is not a fast gate (each says what it runs)
{ [ "$FULL" = 1 ] || [ "$CHECKS_ONLY" = 1 ]; } && FAST=0 # (inside the lock, a fast gate stays fast: the suites it chose run there)
[ "$LIGHT" = 1 ] && [ "$FULL" = 0 ] && [ "$CHECKS_ONLY" = 0 ] && FAST=1 # --light asks for the fast gate's scan of the bridge tests too (below), planned and second-counted with it
LIGHT_BUN_WAS_ALL=0
ASK_FAST="$FAST"
if [ "$FULL" = 1 ]; then
  VIT_ALL=1 BUN_ALL=1 E2E_ALL=1 OLD=1 WEB_ALL=1
  plan_swift_all # no changed list in --full: every Swift package is built
else
  plan_suites || refuse "planning the suites failed (exit $?): nothing runs on a plan that did not finish"
  LIGHT_BUN_WAS_ALL="$BUN_ALL" # (--light: fast_plan below clears it when its scan succeeds)
  [ "$FAST" = 0 ] || fast_plan
  plan_corepack
  plan_check
  plan_swift # outside the second count: it reads the same CHANGED list and nothing else
fi
if [ "$ASK_FAST" = 1 ] && [ "$LIGHT" = 0 ] && [ "$IN_LOCK" = 0 ]; then
  if [ "$FAST" = 1 ]; then
    if [ "${#WEB[@]}${#WEBKIT[@]}${#E2E[@]}" = 000 ]; then FAST_LOCK_SAYS="no heavy lock"; else FAST_LOCK_SAYS="the heavy lock for its browser specs"; fi
    say "fast gate: of the bridge tests only the changed ones, their direct importers and their guards; of the browser specs only the changed spec files, on every project that takes them; of the e2e specs only those that read a changed file (their gate-reads line); no old-client step; $FAST_LOCK_SAYS (CI runs everything after the push)"
  else
    say "full gate, not the fast one: $FAST_WHY"
    [ "$PLAN" = 0 ] && declare -F fast_fallback_log >/dev/null && fast_fallback_log # one line for the evidence (gate-fast.sh)
  fi
fi
if [ "$CHECKS_ONLY" = 1 ]; then VIT=() BUN=() E2E=() E2E_MARKED=() VPROJ=() WEB=() WEBKIT=() SWIFT=() SWIFT_PARSE=() VIT_ALL=0 BUN_ALL=0 E2E_ALL=0 OLD=0 WEB_ALL=0 COREPACK=0; fi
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
  E2E=() E2E_MARKED=() WEB=() WEBKIT=() VIT_ALL=0 BUN_ALL=0 E2E_ALL=0 OLD=0 WEB_ALL=0 COREPACK=0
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
[ -d e2e ] || E2E_ALL=0 # a checkout with no e2e package has no e2e to run (the hook's tests run in such a clone)
[ -d e2e ] && [ -f scripts/old-client.sh ] || OLD=0 # nor the old-client step, nor one without its script
[ -f apps/web/playwright.config.ts ] || { WEB_ALL=0; WEB=(); WEBKIT=(); } # nor web browser specs without the web app's Playwright config
NEED_BUN=0
{ [ "$BUN_ALL" = 1 ] || [ "${#BUN[@]}" -gt 0 ]; } && NEED_BUN=1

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
  printf '%s\n' typecheck lint notices personal size retries timing
  [ "$CHECKS_ONLY" = 0 ] || echo pre-land
  if [ "$VIT_ALL" = 1 ]; then echo vitest-all; elif [ "${#VIT[@]}" -gt 0 ]; then echo vitest; printf '\t%s\n' "${VIT[@]}"; fi
  if [ "$VIT_ALL" = 0 ] && [ "${#VPROJ[@]}" -gt 0 ]; then echo vitest-project; printf '\t%s\n' "${VPROJ[@]}"; fi
  [ "$COREPACK" = 0 ] || echo corepack-install
  # one step per package, its command indented below it (tests are built too: a Swift test file must compile)
  [ "${#SWIFT_PARSE[@]}" = 0 ] || { echo "swift parse (apps/mobile/ios/App)"; printf '\t%s\n' "${SWIFT_PARSE[@]}"; }
  for p in "${SWIFT[@]+"${SWIFT[@]}"}"; do printf 'swift build (%s)\n\tswift build --build-tests\n' "$p"; done
  if [ "$BUN_ALL" = 1 ]; then echo bun-all; elif [ "${#BUN[@]}" -gt 0 ]; then echo bun; printf '\t%s\n' "${BUN[@]}"; fi
  if [ "$E2E_ALL" = 1 ]; then echo e2e-all; elif [ "${#E2E[@]}" -gt 0 ]; then echo e2e; printf '\t%s\n' "${E2E[@]}"; fi
  [ "$OLD" = 0 ] || echo old-client
  if [ "$WEB_ALL" = 1 ]; then echo web-specs-all; elif [ "${#WEB[@]}" -gt 0 ]; then echo web-specs; printf '\t%s\n' "${WEB[@]}"; fi
  if [ "$WEB_ALL" = 0 ] && [ "${#WEBKIT[@]}" -gt 0 ]; then echo web-specs-webkit; printf '\t%s\n' "${WEBKIT[@]}"; fi
  # the Playwright projects each planned browser spec runs on
  web_projects_report >&2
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
[ "$NEED_BUN" = 0 ] || command -v bun >/dev/null 2>&1 || refuse "no bun on PATH: the bridge tests cannot run"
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
# Browser specs are not required: where the web app's Playwright or the browser a spec needs is missing (a sandbox that blocks the
# download), the web specs are dropped from this run with one line saying so, and every other step runs as before. Dropped here, after
# the plan was counted, so no later step starts a browser. Installed, they run as always.
# pw_missing <dir> <chromium|webkit>: 0 when that package's Playwright module or the browser's executable is genuinely absent (the
# probe exits 1), 1 when both are there. Any other result (a probe that threw, was killed or timed out, a half-done install, the
# seatbelt's 71) is an error, never "absent": it refuses, so a broken install cannot pass as a skipped spec.
pw_missing() {
  local rc=0
  (cd "$1" 2>/dev/null || exit 2
    twrap node -e "
const fs = require('fs')
try {
  let pw
  try { pw = require('@playwright/test') } catch (e) { process.exit(e && e.code === 'MODULE_NOT_FOUND' && /@playwright\\/test/.test(String(e.message).split('\\n')[0]) ? 1 : 2) }
  process.exit(fs.existsSync(pw['$2'].executablePath()) ? 0 : 1)
} catch (e) { process.exit(2) }
") >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 1 ;;
    1) return 0 ;;
    *) refuse "could not tell whether Playwright's $2 is installed in $1 (the check exited $rc, not 0 or 1): run pnpm install, then (in $1) pnpm exec playwright install $2" ;;
  esac
}
# said in the outer run only: the run inside the heavy lock probes again but must not say it twice
skip_say() { [ "$IN_LOCK" = 1 ] || say "$*"; }
if [ "$WEB_ALL" = 1 ] || [ "${#WEB[@]}" -gt 0 ] || [ "${#WEBKIT[@]}" -gt 0 ]; then
  if pw_missing apps/web chromium; then
    skip_say "browser specs skipped: the web app's Playwright or its Chromium is not installed (browser tests are not required)"
    WEB_ALL=0 WEB=() WEBKIT=()
  elif [ "$WEB_ALL" = 0 ] && [ "${#WEBKIT[@]}" -gt 0 ] && pw_missing apps/web webkit; then # the iphone project is WebKit
    skip_say "browser specs skipped: the web app's WebKit is not installed (browser tests are not required)"
    WEB=() WEBKIT=()
  fi
fi
if [ "$E2E_ALL" = 1 ] || [ "${#E2E[@]}" -gt 0 ] || [ "$OLD" = 1 ]; then
  if pw_missing e2e chromium; then
    skip_say "e2e specs skipped: Playwright or its Chromium is not installed (browser tests are not required)"
    E2E_ALL=0 OLD=0 E2E=() E2E_MARKED=()
  fi
fi

# web_specs_run <limit s> <project...> -- <spec...>: playwright test in apps/web for those projects and specs, in a process group
# of its own: at the limit INT, TERM, KILL to the whole group (the limit named in the message), and a stop stops it all
web_specs_run() {
  local lim="$1" proj=()
  shift
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
    proj+=("--project=$1")
    shift
  done
  [ "${1:-}" = -- ] && shift
  # Inside a heavy slot (scripts/heavy-lock.sh) the preview port is the slot's own (PW_PORT): taken, it is said here, naming who has
  # it, not as a web spec that cannot reach its server
  if [ -n "${TALOS_HEAVY_SLOT:-}" ] && command -v lsof >/dev/null 2>&1; then
    local pp="${PW_PORT:-4173}" holder
    holder="$(lsof -nP -iTCP:"$pp" -sTCP:LISTEN -Fpc 2>/dev/null | tr '\n' ' ')"
    [ -z "$holder" ] || refuse "the web specs' preview port $pp (heavy slot $TALOS_HEAVY_SLOT's) is in use ($holder: pid, command): a server left by a stopped run, or a run by hand; stop it, or the specs cannot start"
  fi
  # scripts/gate/group-run.pl: the specs in a group of their own, stopped with INT, then TERM, then KILL (Playwright's web server goes
  # down on INT only), at the limit or when the gate is stopped
  twrap bash -c 'cd apps/web && exec perl "$0" "$@"' "$GS/gate/group-run.pl" "$lim" pnpm exec playwright test "${proj[@]}" --forbid-only --workers=2 "$@"
}
step() { # step <name> <command...>: runs it, refuses on failure
  local name="$1" t
  shift
  t=$SECONDS
  say "$name ..."
  "$@" || refuse "$name failed (above)"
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
REC_BEFORE="" REC_EXCUSED0=0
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
  local h
  h="$(git rev-parse -q --verify HEAD 2>/dev/null)" && rm -f "$(rec_cache)/gate-results/$h/$1" "$(rec_cache)/gate-results/$h/$1.tmp"
  REC_BEFORE="$(rec_state)" || REC_BEFORE=""
  REC_EXCUSED0="$(rec_excused_bytes)"
}
# rec_end <step> <the command the step ran, without its env>: after the step passed
rec_end() {
  local id="$1" cmd="$2" dir sha tree v tf slots cache
  cache="$(rec_cache)"
  [ -n "${HOME:-}" ] || return 0
  [ -n "$REC_BEFORE" ] || { say "not recorded for CI ($id): the work tree is not exactly the commit (a change, an untracked or assume-unchanged file, a sparse checkout)"; return 0; }
  [ "$(rec_state)" = "$REC_BEFORE" ] || { say "not recorded for CI ($id): the commit or the work tree changed while the step ran"; return 0; }
  [ "$(rec_excused_bytes)" = "$REC_EXCUSED0" ] || { say "not recorded for CI ($id): the step passed with an excused failure"; return 0; }
  sha="${REC_BEFORE%% *}" tree="${REC_BEFORE##* }"
  dir="$cache/gate-results/$sha"
  # the factor as the tests read it: a number of at least 1, else 1 (vitest.config.ts, test-parallel.ts)
  tf="$(awk -v n="${TALOS_TEST_TIME_FACTOR:-}" 'BEGIN { print (n ~ /^[0-9]+(\.[0-9]+)?$/ && n + 0 >= 1) ? n + 0 : 1 }')"
  slots="${TALOS_HEAVY_SLOTS:-$(head -1 "$cache/heavy-slots" 2>/dev/null)}"
  (
    umask 077
    mkdir -p "$dir" || exit 1
    {
      echo "talos-gate-result v1"
      echo "step=$id"
      echo "cmd=$cmd"
      echo "sha=$sha"
      echo "tree=$tree"
      echo "gate=$GATE_ID"
      echo "at=$(date +%s)"
      echo "machine=$(hostname -s 2>/dev/null)"
      echo "uid=$(id -u)"
      echo "ci=true" # the step ran with CI=true (its env CI=true)
      echo "time_factor=$tf"
      echo "heavy_slots=${slots//[!0-9]/}"
      echo "bun=$(bun --version 2>/dev/null | head -1 | tr -d ' \r' | grep . || echo none)"
      for v in $(compgen -e | LC_ALL=C sort); do
        case "$v" in TALOS_* | BUN_* | NODE_OPTIONS | TZ | CI_HOSTILE | CI_NIGHTLY) printf 'env.%s=%s\n' "$v" "$(printf '%s' "${!v}" | rec_sha)" ;; esac
      done
      echo "end"
    } >"$dir/$id.tmp" && mv -f "$dir/$id.tmp" "$dir/$id"
  ) && say "recorded for CI: $id at ${sha:0:7} (gate $GATE_ID)" || say "not recorded for CI ($id): $dir could not be written"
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
# factor), under the machine's desktop mutex like the Mac app's Swift test script. The Mac app runs its Core tests only (CI runs
# its Integration and GUI tests), at test.sh's parallel width; every other package runs all its tests. A run that ran no test
# fails: swift test exits 0 when a filter matches nothing. Without Xcode the Command Line Tools keep Testing.framework outside
# the default search path: the same flags as test.sh.
swift_build() {
  local p="$1" lim="${GATE_SWIFT_LIMIT:-}" top="$PWD" F=/Library/Developer/CommandLineTools/Library/Developer/Frameworks rc out
  local flags=() lock=() only=()
  case "$lim" in '' | *[!0-9]* | 0) lim=$((900 * TALOS_TEST_TIME_FACTOR)) ;; esac
  if ! xcodebuild -version >/dev/null 2>&1 && [ -d "$F" ]; then
    flags=(-Xswiftc -F -Xswiftc "$F" -Xlinker -F -Xlinker "$F" -Xlinker -rpath -Xlinker "$F")
  fi
  if [ -f "$GS/heavy-lock.sh" ] && ! bash "$GS/heavy-lock.sh" held desktop; then
    lock=(bash "$GS/heavy-lock.sh" desktop "gate swift build ($p)" --)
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
# swift_limited <folder> <seconds> <cmd...>: cmd in that folder, under swift_build's lock, its whole process group stopped at the limit
swift_limited() {
  local dir="$1" secs="$2"
  shift 2
  (cd "$dir" && "${lock[@]+"${lock[@]}"}" perl -e '$t=shift; $p=fork; if(!$p){setpgrp(0,0); exec @ARGV} $SIG{ALRM}=sub{kill "TERM",-$p; sleep 5; kill "KILL",-$p; exit 142}; alarm $t; waitpid($p,0); exit($? & 127 ? 128+($? & 127) : $? >> 8)' \
    "$secs" "$@")
}

# swift_parse: swiftc -parse on each file of SWIFT_PARSE (the Xcode app's changed files); every one is tried, any failure fails
swift_parse() {
  local f rc=0
  for f in "${SWIFT_PARSE[@]}"; do swiftc -parse "$f" || rc=1; done
  return $rc
}

STAMP_BEFORE="" STAMP_SKIPPED="" # the state the steps start from, and what was skipped (checks_stamp)
if [ "$IN_LOCK" = 0 ]; then
  STAMP_BEFORE="$(rec_state)" || STAMP_BEFORE=""
  step typecheck twrap pnpm -s typecheck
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
  else step personal env CHECK_EXTRA_RULES="$EXTRA" bash "$GS/check-no-personal.sh"; fi
  step size twrap pnpm exec vitest run --project scripts scripts/size-budget.test.ts
  # no test retry anywhere: configs, commands, test files (scripts/ci-no-retries.test.ts)
  step retries twrap pnpm exec vitest run --project scripts scripts/ci-no-retries.test.ts
  # the 1,000-line cap is a WARNING: one plain line per production file over it, in the gate's own output, never a refusal
  if [ -f scripts/size-report.ts ]; then twrap node scripts/size-report.ts --warn >&2 || say "size: could not list the files over the limit (a warning only)"; fi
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
  # how many tests this change adds or removes, one line (information only: never refuses, and a counter that breaks says nothing)
  if [ -n "$BASE" ] && [ -f scripts/test-delta.ts ]; then td="$(twrap node scripts/test-delta.ts --base "$BASE" 2>/dev/null | head -1)"; [ -z "$td" ] || say "$td"; fi
  # a file that loses its executable bit without a commit saying so (edits over \\wsl$ did, twice: scripts/gate/exec-bits.sh)
  if [ -n "$BASE" ]; then step "exec bits" bash "$GS/gate/exec-bits.sh" "$BASE"; else STAMP_SKIPPED="$STAMP_SKIPPED exec bits"; fi
  # every Swift package the change touches must build, its tests too (the fast gate as well: nothing else here compiles Swift)
  # the Xcode app is not a package: its changed files get a syntax check, no build (cheap, and a parse error is what a build would say first)
  [ "${#SWIFT_PARSE[@]}" = 0 ] || step "swift parse (apps/mobile/ios/App)" swift_parse
  for p in "${SWIFT[@]+"${SWIFT[@]}"}"; do step "swift build ($p)" swift_build "$p"; done
fi

# ---- the suites: under the machine's heavy lock ---------------------------------------------------------------------------
# The tests are the heavy part. They run under the lock CI's suites take (scripts/heavy-lock.sh, one per machine), so a gate never
# runs its tests beside CI's, and the light steps above stay outside it, as CI's do. One hold for all of them: this script runs
# again, suites only, inside the lock. Inside a holder already (a CI job), heavy-lock.sh passes straight through.
# The fast gate takes no lock when it has no browser specs: it runs a handful of test files beside whatever else runs, a few at a
# time (GATE_FAST_JOBS). Its own browser specs (a changed spec file) run under the lock like the planned gate's: a web server
# and up to two browsers beside CI's suites flake each other's timing, and take the preview port.
if [ "$LIGHT" = 1 ] || { [ "$FAST" = 1 ] && [ "${#WEB[@]}${#WEBKIT[@]}${#E2E[@]}" = 000 ]; }; then
  : # the suites run straight (a light run never takes the lock, whatever it plans), below
elif [ "$IN_LOCK" = 0 ] && [ "$VIT_ALL$BUN_ALL$E2E_ALL$OLD$WEB_ALL${#VIT[@]}${#BUN[@]}${#E2E[@]}${#VPROJ[@]}${#WEB[@]}${#WEBKIT[@]}" != 00000000000 ] && [ ! -f "$GS/heavy-lock.sh" ]; then
  say "no heavy-lock.sh here, suites run unlocked" # a copy of the gate alone (its own tests); the checkout always has it
elif [ "$IN_LOCK" = 0 ] && [ "$VIT_ALL$BUN_ALL$E2E_ALL$OLD$WEB_ALL${#VIT[@]}${#BUN[@]}${#E2E[@]}${#VPROJ[@]}${#WEB[@]}${#WEBKIT[@]}" != 00000000000 ]; then
  TF_PASS=() # the mark, on the inner command only (the factor above)
  [ "$TF_MINE" = 0 ] || TF_PASS=(env TALOS_TIME_FACTOR_SOURCE=gate)
  bash "$GS/heavy-lock.sh" run "gate ($(basename "$PWD"))" -- "${TF_PASS[@]+"${TF_PASS[@]}"}" bash "$GS/gate.sh" --in-heavy-lock "${ARGS[@]+"${ARGS[@]}"}"
  rc=$?
  [ "$rc" = 75 ] && refuse "the tests could not get the heavy lock (scripts/heavy-lock.sh status shows who has it)"
  [ "$rc" = 0 ] || exit "$rc" # the run inside said why
  say "passed"
  exit 0
fi

if [ "$VIT_ALL" = 1 ]; then
  tstep "tests (every Vitest project)" pnpm exec vitest run
elif [ "${#VIT[@]}" -gt 0 ]; then
  # never excused: vitest related picks a test because it imports a changed file (through any module), so it is this change's
  # (a known flaky test that fails here is rerun alone, as in any test step)
  rstep "tests (vitest related)" "${LN[@]+"${LN[@]}"}" pnpm exec vitest related --run "${LW[@]+"${LW[@]}"}" "${VIT[@]}"
fi
if [ "$VIT_ALL" = 0 ] && [ "${#VPROJ[@]}" -gt 0 ]; then
  # shellcheck disable=SC2046
  tstep "tests (whole Vitest project, for a deleted file: ${VPROJ[*]})" "${LN[@]+"${LN[@]}"}" pnpm exec vitest run "${LW[@]+"${LW[@]}"}" $(printf -- '--project %s ' "${VPROJ[@]}")
fi
# the installer's core tests once more with a corepack pnpm first on PATH (scripts/corepack-install-tests.sh), as a Mac set up
# by SETUP.md has it: a harness fault that only a corepack pnpm shows reached main (KIT-8, 05676ca3)
# (a Mac's step, as in CI: elsewhere it is said to be skipped, so a Linux gate does not need corepack)
if [ "$COREPACK" = 1 ]; then
  if [ "$(uname -s)" = Darwin ]; then tstep "tests (the installer tests, a corepack pnpm first on PATH)" bash scripts/corepack-install-tests.sh
  else say "the installer tests with a corepack pnpm first on PATH: skipped, they run on a Mac only"; fi
fi
if [ "$BUN_ALL" = 1 ]; then
  rec_begin bun-all
  tstep "tests (the whole bridge suite)" env CI=true bash -c 'cd apps/bridge && exec bun run scripts/test-parallel.ts'
  rec_end bun-all 'bun run scripts/test-parallel.ts'
elif { [ "$FAST" = 1 ] || [ "$LIGHT" = 1 ]; } && [ "${#BUN[@]}" -gt 0 ]; then
  # one process per file, as CI runs them, and fewer at a time than the whole suite takes: no lock keeps CI's runs apart
  # (--light: the same, niced like its Vitest step, and it never takes the lock)
  FAST_JOBS="${GATE_FAST_JOBS:-2}"
  case "$FAST_JOBS" in '' | *[!0-9]* | 0) FAST_JOBS=2 ;; esac
  FAST_LIST="$(mktemp "${TMPDIR:-/tmp}/gate-fast-XXXXXX")" || refuse "no temp file for the list of bridge test files"
  trap 'rm -f "$FAST_LIST"' EXIT
  printf '%s\n' "${BUN[@]#apps/bridge/}" >"$FAST_LIST"
  tstep "tests (${#BUN[@]} bridge files, $FAST_JOBS at a time, $([ "$IN_LOCK" = 1 ] && echo 'under the heavy lock for the browser specs' || echo 'no heavy lock'))" \
    "${LN[@]+"${LN[@]}"}" bash -c 'cd apps/bridge && exec bun run scripts/test-parallel.ts --jobs "$0" --files "$1"' "$FAST_JOBS" "$FAST_LIST"
elif [ "${#BUN[@]}" -gt 0 ]; then
  # the paths are relative to the repository; bun runs in apps/bridge
  tstep "tests (bridge files)" bash -c 'cd apps/bridge && exec bun test --timeout=$((5000 * TALOS_TEST_TIME_FACTOR)) "${@#apps/bridge/}"' bun-tests "${BUN[@]}"
fi
# e2e: one worker (its relay runs inside the worker), Chromium (the config's one project)
if [ "$E2E_ALL" = 1 ]; then
  tstep "tests (every e2e spec)" bash -c 'cd e2e && E2E_WORKERS=1 exec pnpm exec playwright test --workers=1'
elif [ "${#E2E[@]}" -gt 0 ]; then
  tstep "tests (e2e specs)" bash -c 'cd e2e && E2E_WORKERS=1 exec pnpm exec playwright test --workers=1 "$@"' e2e "${E2E[@]}"
fi
# the saved web bundle that is live now, against this tree (a failing spec refuses: GATING=1 in scripts/old-client.sh)
[ "$OLD" = 0 ] || step "tests (old client: the saved web bundle)" twrap bash scripts/old-client.sh
# the web app's browser specs, on Chromium, in a process group of their own with a time limit (WEB_SPECS_LIMIT, 900 s)
# every spec (--full: 882 tests, 7.5 min on Cyclops) gets an hour, its own limit; a planned set gets 15 minutes, unless it is over
# the cap (WEB_SPECS_MAX): that is every touched spec, near the whole set, so it gets the hour too
if [ "$WEB_ALL" = 1 ] || [ "${#WEB[@]}" -gt "$(web_specs_max)" ]; then WEB_LIMIT_NAME=WEB_SPECS_FULL_LIMIT WEB_LIMIT="${WEB_SPECS_FULL_LIMIT:-3600}" WEB_DEFAULT=3600
else WEB_LIMIT_NAME=WEB_SPECS_LIMIT WEB_LIMIT="${WEB_SPECS_LIMIT:-900}" WEB_DEFAULT=900; fi
case "$WEB_LIMIT" in '' | *[!0-9]* | 0) WEB_LIMIT=$WEB_DEFAULT ;; esac
export WEB_LIMIT_NAME
# ONE run, all three projects: each spec runs on the project that owns it (apps/web/playwright.config.ts: DESKTOP_SPECS on desktop,
# the permission sheet on iphone-se, the rest on iphone), so a project that owns none of the named specs runs nothing and the run
# fails only when NO project ran a test (no pass-with-no-tests flag: a spec that matches no project is an error, never a pass). The
# change's own specs (WEBKIT) are a subset of WEB; both are named. --full and a change over the cap name no file: every spec.
if [ "$WEB_ALL" = 1 ] || [ "${#WEB[@]}" -gt 0 ] || [ "${#WEBKIT[@]}" -gt 0 ]; then
  WEB_RUN=()
  [ "$WEB_ALL" = 1 ] || uniq_into WEB_RUN "${WEB[@]+"${WEB[@]}"}" "${WEBKIT[@]+"${WEBKIT[@]}"}"
  tstep "tests (web browser specs, Chromium)" web_specs_run "$WEB_LIMIT" desktop iphone iphone-se -- "${WEB_RUN[@]+"${WEB_RUN[@]}"}"
fi
[ "$IN_LOCK" = 1 ] && exit 0 # the run outside says passed
[ "$CHECKS_ONLY" = 0 ] || checks_stamp
[ "$VIT_ALL$BUN_ALL$E2E_ALL$OLD$WEB_ALL${#VIT[@]}${#BUN[@]}${#E2E[@]}${#VPROJ[@]}${#WEB[@]}${#WEBKIT[@]}" != 00000000000 ] || say "no test suite is touched by this change"
say "passed"
