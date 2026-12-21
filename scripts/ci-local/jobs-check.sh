# scripts/ci-local/jobs-check.sh: the check job: its suites, the quiet and loud groups, check's parts on other machines, the part jobs, report-ci/fast. Part of scripts/ci-local.sh, which sources it before any wait (functions and
# fixed values only, unchanged from when they were in ci-local.sh). Not run on its own.
# KIT_SKIP (plan_skips): nothing the install and kit tests run changed since the last green commit, so they are left out.
# Arguments, if any, go to Vitest last (the macOS-only subset's files: step_macos_subset).
step_vitest() {
  # Files the scripts project leaves out go in TALOS_VITEST_SKIP (comma-separated globs, read by vitest.config.ts): Vitest ignores a
  # command-line --exclude for projects. The globs are relative to the scripts folder.
  local skip=""
  if [ "${KIT_SKIP:-0}" = 1 ]; then
    skip="**/root-install*.test.ts,**/kit-tests.test.ts"
    echo "ci-local: install and kit tests skipped: nothing they run changed since the last green commit"
  fi
  # The two longest installer tests (kit-tests 529 s, root-install-v1-gate 506 s) set the length of this run, so only the nightly and a
  # release dispatch (CI_RELEASE=1) take them; the other installer tests stay in every run.
  if [ "${CI_NIGHTLY:-}" != 1 ] && [ "${CI_RELEASE:-}" != 1 ]; then
    skip="${skip:+$skip,}**/kit-tests.test.ts,**/root-install-v1-gate.test.ts"
  fi
  # The full run (--full, and every dispatch of the runner) also runs self-test.sh's suites inside test-default-agent.sh; kit-tests.test.ts
  # (its full self-test) runs only in the nightly and a release dispatch now, as the long installer tests above.
  # --retry=0: no test runs twice, whatever the commit's own config says (the owner's rule: no retries anywhere; scripts/ci-no-retries.test.ts).
  # The flake reporter (ours, not the commit's) stays: it writes a test that passed only on a retry to CI_FLAKE_FILE, and none can now.
  # The WSL distro's tests (vitest.config.ts, OFF_PUSH_LANE) are off the push lanes: they run on Linux (Titan), in the nightly and on --full.
  local lane=""
  if [ "$(uname -s)" = Linux ] || [ "$FULL" != 0 ] || [ "${CI_NIGHTLY:-}" = 1 ]; then lane=1; fi
  # CI_VITEST_WORKERS (repository variable, docs/CI-MACHINES.md): Vitest's own worker count, 1 to the core count; bun and the other steps keep CI_WORKERS.
  # Inside the owner's weekday window (schedule.sh) it is capped at TALOS_CI_DAY_WORKERS (5) like CI_WORKERS is. A bad value is a line in
  # $RESULTS/<job>.warn, which report() prints into the GitHub job log (the step's own output goes to the check log file only).
  local w="$CI_WORKERS" wsrc=CI_WORKERS v="${CI_VITEST_WORKERS:-}" dcap="${TALOS_CI_DAY_WORKERS:-5}" bad=""
  if [ -n "$v" ]; then
    case "$v" in
      *[!0-9]* | ???????*) bad=1 ;;
      *) if [ "$((10#$v))" -ge 1 ] && [ "$((10#$v))" -le "$CI_CPUS" ]; then w=$((10#$v)); wsrc=CI_VITEST_WORKERS; else bad=1; fi ;;
    esac
    if [ -n "$bad" ]; then
      echo "::warning::ci-local: CI_VITEST_WORKERS '$v' is not a whole number from 1 to $CI_CPUS; Vitest uses CI_WORKERS ($CI_WORKERS)"
      echo "warning: CI_VITEST_WORKERS '$v' is not a whole number from 1 to $CI_CPUS; Vitest used CI_WORKERS ($CI_WORKERS)" >> "$RESULTS/${CI_JOBNAME:-check}.warn"
    fi
  fi
  if [ "$wsrc" = CI_VITEST_WORKERS ] && case "$dcap" in '' | *[!0-9]*) false ;; *) [ "$w" -gt "$dcap" ] ;; esac &&
    [ -f "$CI_LOCAL_LIB/../ci-runner/schedule.sh" ] && (. "$CI_LOCAL_LIB/../ci-runner/schedule.sh" && ci_in_day_window); then
    echo "warning: CI_VITEST_WORKERS $w capped at $dcap: inside the owner's weekday window" >> "$RESULTS/${CI_JOBNAME:-check}.warn"
    w=$dcap wsrc="CI_VITEST_WORKERS capped by the weekday window"
  fi
  echo "[vitest] workers $w ($wsrc)"
  # A light sampler: the peak 1-minute load average during this step, every 10 s. It ends with the step, and when ci-local.sh's main shell
  # is gone (a killed run) it ends itself; the run's cleanup (ci_end_run) stops the job's group too, so it is never left behind.
  local peakf sampler rc=0
  peakf="$(mktemp)" || peakf=""
  if [ -n "$peakf" ]; then
    (
      parent=$$ # in a subshell $$ is still ci-local.sh's main shell, whose end ends the sampler
      sl=""
      trap '[ -z "$sl" ] || kill "$sl" 2>/dev/null; exit 0' TERM INT
      while kill -0 "$parent" 2>/dev/null; do
        l=$(LC_ALL=C uptime | sed 's/.*load averages*: //' | awk '{gsub(",","",$1); print $1}')
        [ -z "$l" ] || { p=$(cat "$peakf" 2>/dev/null); awk -v a="$l" -v b="${p:-0}" 'BEGIN{exit !(a+0>b+0)}' && echo "$l" > "$peakf"; }
        sleep 10 & sl=$!; wait "$sl"; sl="" # a reaped sleep's pid is never signalled
      done
    ) </dev/null >/dev/null 2>&1 &
    sampler=$!
  fi
  TALOS_LINUX_LANE="$lane" TALOS_VITEST_SKIP="$skip" TALOS_KIT_FULL_SELF_TEST="$FULL" pnpm test --maxWorkers="$w" \
    --retry=0 --reporter=default --reporter="$ROOT/scripts/ci-flake-vitest.ts" --reporter="$ROOT/scripts/ci-test-results-vitest.ts" "$@" || rc=$?
  if [ -n "$peakf" ]; then
    kill "$sampler" 2>/dev/null; wait "$sampler" 2>/dev/null
    printf '[vitest] peak load %.2f\n' "$(cat "$peakf" 2>/dev/null || echo 0)"
    rm -f "$peakf"
  fi
  return "$rc"
}
# The installer's core tests once more with a corepack pnpm first on PATH (scripts/corepack-install-tests.sh, as `pnpm
# test:corepack-install`), as a Mac set up by SETUP.md has it: its own step, because a harness fault that only a corepack pnpm
# shows (KIT-8, red at 05676ca3) passed on every CI machine, whose pnpm is not corepack's. Left out with the install tests
# themselves when nothing they run changed (KIT_SKIP), and runs on a Mac only (the pnpm a user's Mac has; Titan's Linux check does not
# double it, nor need a Node with corepack); on a Mac without corepack it fails ("corepack missing"), never skips.
step_corepack_install() {
  if [ "${KIT_SKIP:-0}" = 1 ]; then
    echo "ci-local: the install tests with a corepack pnpm skipped: nothing they run changed since the last green commit"
    return 0
  fi
  if [ "$(uname -s)" != Darwin ]; then
    echo "ci-local: the install tests with a corepack pnpm skipped: they run on a Mac only"
    return 0
  fi
  pnpm test:corepack-install
}
# The two halves of the bridge suite (test-parallel.ts). A commit forked before that runner existed has only the plain one, so
# the first half does nothing and the second runs all of it.
BUN_RUNNER=apps/bridge/scripts/test-parallel.ts SLOW_PREFIX=test/schedules/
# ---------- reusing the gate's result (docs/CI-LOCAL.md, "Reusing the gate's result") ----------
# gate.sh writes down a whole bridge suite that passed on exactly one commit (rec_end there: <cache>/gate-results/<sha>/bun-all, key=value
# lines, "end" last). When the gate that landed a commit ran the whole bridge suite (any change under apps/bridge/), this run's two
# bridge steps, which together are that same suite split in two (--only and --skip of one prefix), need not run it again. Every one of
# these must hold, and any doubt runs the step as ever, saying why (reuse_no):
#   - this run may reuse at all: the first local-ci run of this commit on this machine (a rerun, a --full run, which is every dispatch and
#     the nightly, the hostile run, a part or report-only run and an owner's off switch never reuse: a rerun that a gate's green answered
#     would turn a red CI run into a green with no test run), and CI_REUSE / <cache>/reuse-off is not 0 / there
#   - the record is the gate's own file: a regular file, not a link, owned by this user, nobody else may write it nor the folders
#     above it; whole (first line, "end" last, every key once)
#   - the same commit, the same tree (read from git here, not from the record), checked out here, the same step and the same command
#   - on this machine, as this user, not older than CI_REUSE_MAX_AGE (a day) and not from the future
#   - a time factor (the tests' budgets) no higher than this run's, the same heavy slots, bun, and every knob that changes what a test does: TALOS_*, BUN_*,
#     NODE_OPTIONS, TZ and the hostile flags, as hashes, equal both ways except this run's and the gate's own bookkeeping
#   - the same CI: the gate runs this suite with CI=true (env CI=true in gate.sh), as the runner does, because under it bun refuses a
#     committed .only and a missing snapshot, which a plain local run passes and no lint catches; a run whose CI differs does not reuse
#   - the record and its folder were made before this run began (ctime, which no one can backdate: the commit's own install and build
#     scripts, run by this user after it began, cannot make one), and nothing else wrote them since
# Not compared, because the tests are meant to be hermetic against them: the rest of the environment (PATH, TMPDIR, the Claude session
# variables of a builder's shell) and the tools' versions but bun's.
REUSE_MAX_AGE="${CI_REUSE_MAX_AGE:-86400}"
REUSE_ENV_IGNORED="TALOS_MACHINE TALOS_HELD_LOCKS TALOS_HEAVY_SLOT TALOS_TEST_TMUX_PREFIX TALOS_SHARED_LOCK_HELD TALOS_CI_SLOT_RUN TALOS_CI_NESTED TALOS_LIVE_FENCE_ACTIVE TALOS_LIVE_FENCE_NO_LOCK TALOS_TEST_JUNIT_DIR TALOS_TEST_TIME_FACTOR BUN_INSTALL BUN_INSTALL_CACHE_DIR"
GATE_BUN_ALL='bun run scripts/test-parallel.ts' # the command gate.sh ran for its bun-all step
reuse_sha() { perl -MDigest::SHA=sha256_hex -e 'local $/; print sha256_hex(scalar(<STDIN>) // "")'; }
reuse_no() { # reuse_no <gate step> <this run's step> <why>: said in the log, false
  echo "ci-local: not reusing the gate's result for $1 ($2): $3"
  return 1
}
reuse_off_why() { # why this run never reuses, or nothing
  if [ "${CI_REUSE:-1}" != 1 ]; then echo "CI_REUSE is not 1 (it is '${CI_REUSE}'): reuse is off"
  elif [ -e "$CACHE/reuse-off" ]; then echo "the reuse-off file is there"
  elif [ "${CI_HOSTILE:-}" = 1 ]; then echo "a hostile run never reuses"
  elif [ -n "${CI_NIGHTLY:-}" ]; then echo "the nightly never reuses"
  elif [ "$FULL" != 0 ]; then echo "a --full run (every dispatch, and the nightly) asks for every test"
  elif [ "${CI_STATUS_PREFIX:-local-ci}" != local-ci ]; then echo "this is not a local-ci run (${CI_STATUS_PREFIX})"
  elif [ "${REUSE_FIRST_RUN:-0}" != 1 ]; then echo "this commit ran here before, and a rerun tests everything again"
  fi
}
reuse_val() { # reuse_val <key>: the record's value for it, when it has exactly one line for the key
  awk -v k="$1" 'index($0, k "=") == 1 { n++; v = substr($0, length(k) + 2) } END { if (n == 1) print v; else exit 1 }' "$REUSE_REC"
}
reuse_env_now() { # NAME=<sha256 of the value> for each knob this process has, in the record's order
  local v
  for v in $(compgen -e | LC_ALL=C sort); do
    case "$v" in TALOS_* | BUN_* | NODE_OPTIONS | TZ | CI_HOSTILE | CI_NIGHTLY | CI_RELEASE) ;; *) continue ;; esac
    case " $REUSE_ENV_IGNORED " in *" $v "*) continue ;; esac
    printf '%s=%s\n' "$v" "$(printf '%s' "${!v}" | reuse_sha)"
  done
}
reuse_env_rec() { sed -n 's/^env\.//p' "$REUSE_REC" | awk -F= -v ig=" $REUSE_ENV_IGNORED " 'index(ig, " " $1 " ") == 0' | LC_ALL=C sort; }
reuse_gate_step() { # reuse_gate_step <gate step> <the command the gate ran> <this run's step>: 0 when the gate's result stands in for it
  local id="$1" cmd="$2" what="$3" why dir f at now tree gate slots tf stamp d k
  why="$(reuse_off_why)"
  [ -z "$why" ] || { reuse_no "$id" "$what" "$why"; return 1; }
  [ "${#SHA}" = 40 ] || { reuse_no "$id" "$what" "no commit sha"; return 1; }
  dir="$CACHE/gate-results/$SHA" f="$dir/$id" REUSE_REC="$dir/$id"
  [ -e "$f" ] || [ -L "$f" ] || { reuse_no "$id" "$what" "the gate left none for this commit"; return 1; }
  # the gate's own file: not a link, this user's, nobody else may write it, its folder or the folder of folders
  # (the record and its folder also: made before this run began, by their ctime)
  perl -e 'sub ok { my ($p, $t, $before) = @_; my @s = lstat($p) or return 0; return 0 if -l _; return 0 if $t eq "d" ? !-d _ : !-f _; return 0 if $s[4] != $<; return 0 if $s[2] & 022; return 0 if defined $before && $s[10] > $before; 1 }
    exit(ok($ARGV[0], "f", $ARGV[3]) && ok($ARGV[1], "d", $ARGV[3]) && ok($ARGV[2], "d") ? 0 : 1)' "$f" "$dir" "$CACHE/gate-results" "${T_SLOT:-$(date +%s)}" ||
    { reuse_no "$id" "$what" "the record is not the gate's own file (a link, or another user's, or others can write it or its folders, or it was written after this run began)"; return 1; }
  [ "$(head -1 "$f")" = "talos-gate-result v1" ] && [ "$(tail -1 "$f")" = end ] ||
    { reuse_no "$id" "$what" "the record is partial or not the gate's format"; return 1; }
  for k in step cmd sha tree gate at machine uid ci time_factor heavy_slots bun; do
    reuse_val "$k" > /dev/null || { reuse_no "$id" "$what" "the record lacks $k, or has it twice"; return 1; }
  done
  [ "$(reuse_val step)" = "$id" ] || { reuse_no "$id" "$what" "the record is for another step"; return 1; }
  [ "$(reuse_val cmd)" = "$cmd" ] || { reuse_no "$id" "$what" "the gate ran another command ($(reuse_val cmd))"; return 1; }
  [ "$(git rev-parse HEAD 2>/dev/null)" = "$SHA" ] || { reuse_no "$id" "$what" "this checkout is not the commit"; return 1; }
  [ "$(reuse_val sha)" = "$SHA" ] || { reuse_no "$id" "$what" "the record is for another commit"; return 1; }
  tree="$(git rev-parse "$SHA^{tree}" 2>/dev/null)"
  [ -n "$tree" ] && [ "$(reuse_val tree)" = "$tree" ] || { reuse_no "$id" "$what" "the record is for another tree"; return 1; }
  at="$(reuse_val at)"
  case "$at" in '' | *[!0-9]* | ???????????????*) reuse_no "$id" "$what" "the record has no usable time"; return 1 ;; esac
  now="$(date +%s)"
  [ $((now - 10#$at)) -ge -60 ] && [ $((now - 10#$at)) -le "$REUSE_MAX_AGE" ] ||
    { reuse_no "$id" "$what" "the record is older than $REUSE_MAX_AGE s, or from the future (at $at, now $now)"; return 1; }
  [ "$(reuse_val machine)" = "$(hostname -s 2>/dev/null)" ] || { reuse_no "$id" "$what" "the record is from another machine"; return 1; }
  [ "$(reuse_val uid)" = "$(id -u)" ] || { reuse_no "$id" "$what" "the record is another user's"; return 1; }
  [ "$(reuse_val ci)" = "${CI:-}" ] || { reuse_no "$id" "$what" "another CI variable (here '${CI:-}', the gate's '$(reuse_val ci)')"; return 1; }
  tf="$(awk -v n="${TALOS_TEST_TIME_FACTOR:-}" 'BEGIN { print (n ~ /^[0-9]+(\.[0-9]+)?$/ && n + 0 >= 1) ? n + 0 : 1 }')"
  # A higher factor gives every test a longer budget, so a pass at a higher factor proves less. The gate's factor may be lower than
  # this run's or equal (its tests had budgets as tight as these or tighter: this run would pass too), never higher. The factor
  # follows the machine's load (scripts/talos-machine.sh), so the two differ often and equal-only would almost never reuse.
  # Known limit: a test that waits t(ms) and asserts nothing happened has a longer window at a higher factor. Those windows scale with
  # the machine's speed (a loaded machine is slower), so a shorter window at a lower factor is the same strength for its machine and is taken as equal.
  gtf="$(reuse_val time_factor)"
  case "$gtf" in '' | *[!0-9.]* | *.*.* | .* | *.) reuse_no "$id" "$what" "the record's time factor is not a number ('$gtf')"; return 1 ;; esac
  awk -v g="$gtf" -v h="$tf" 'BEGIN { exit (g + 0 >= 1 && g + 0 <= h + 0) ? 0 : 1 }' ||
    { reuse_no "$id" "$what" "another time factor (the gate's $gtf, this run's $tf: the gate's must be 1 or more and no higher than this run's, or its tests had longer budgets)"; return 1; }
  slots="${TALOS_HEAVY_SLOTS:-$(head -1 "$CACHE/heavy-slots" 2>/dev/null)}"
  [ "$(reuse_val heavy_slots)" = "${slots//[!0-9]/}" ] || { reuse_no "$id" "$what" "another number of heavy slots"; return 1; }
  [ "$(reuse_val bun)" = "${RUN_BUN:-none}" ] || { reuse_no "$id" "$what" "another bun (here ${RUN_BUN:-none}, the gate's $(reuse_val bun))"; return 1; }
  if [ "$(reuse_env_now)" != "$(reuse_env_rec)" ]; then
    d="$(diff <(reuse_env_now) <(reuse_env_rec) | sed -n 's/^[<>] \([^=]*\)=.*/\1/p' | LC_ALL=C sort -u | tr '\n' ' ')"
    reuse_no "$id" "$what" "another environment (a knob that changes what a test does differs: ${d% })"
    return 1
  fi
  gate="$(reuse_val gate)"
  case "$gate" in '' | *[!0-9A-Za-z-]*) reuse_no "$id" "$what" "the record names no gate"; return 1 ;; esac
  stamp="$(perl -e '@t = gmtime($ARGV[0]); printf "%04d-%02d-%02dT%02d:%02d:%02dZ", $t[5] + 1900, $t[4] + 1, @t[3, 2, 1, 0]' "$((10#$at))")"
  echo "ci-local: reused the gate's result for $id (gate $gate, $stamp) in place of $what: the same commit ${SHA:0:7} and tree ${tree:0:7}, the same command ($cmd), on $WHERE, $((now - 10#$at)) s old; not run again here"
  printf '%s\t%s\t%s\t%s\n' "$id" "$what" "$gate" "$stamp" >> "$(reuse_file)"
}
# the job's file of the steps it took from the gate ("<gate step>\t<its step>\t<gate>\t<time>"), beside its flake file in the run's results; report() reads it
reuse_file() { if [ -n "${CI_FLAKE_FILE:-}" ]; then printf '%s\n' "${CI_FLAKE_FILE%.flaky}.reused"; else echo /dev/null; fi; }
reuse_prepare() { # once per run, before its jobs: the gate's results older than any a run reads are swept, and REUSE_FIRST_RUN says whether this
  # commit ran here before (a log of an earlier run of it counts: a rerun moves it to prev/)
  [ ! -d "$CACHE/gate-results" ] || find "$CACHE/gate-results" -mindepth 1 -maxdepth 1 -mtime +2 -exec rm -rf {} + 2>/dev/null
  REUSE_FIRST_RUN=1
  [ -z "$(ls "$LOGS/$SHORT"-*.log "$LOGS/prev/$SHORT"-*.log 2>/dev/null)" ] || REUSE_FIRST_RUN=0
}
reuse_report() { # reuse_report <job>: a line of the run's output for each step the job took from the gate; REUSE_SAYS is the words for its status
  local f="$RESULTS/$1.reused"
  REUSE_SAYS=""
  [ -s "$f" ] || return 0
  REUSE_SAYS=", reused the gate's $(cut -f1 "$f" | sort -u | tr '\n' ' ' | sed 's/ $//; s/ /, /g') ($(cut -f2 "$f" | sort -u | sed 's/^step_bun_//' | tr '\n' '+' | sed 's/+$//'); gate $(head -1 "$f" | cut -f3))"
  awk -F'\t' -v j="$1" '{ print "  ~ " j ": reused the gate'"'"'s result for " $1 " (gate " $3 ", " $4 ") in place of " $2 }' "$f"
}
reuse_timings() { # the reused=<job>:<gate step>[+<gate step>],... column of timings.tsv, or reused=-
  local f out=""
  for f in "$RESULTS"/*.reused; do
    [ -s "$f" ] || continue
    out="${out:+$out,}$(basename "$f" .reused):$(cut -f1 "$f" | sort -u | tr '\n' '+' | sed 's/+$//')"
  done
  echo "reused=${out:--}"
}
# No failed file runs once more: the runner is never given --retry-failed (scripts/ci-no-retries.test.ts).
step_bun_schedules() {
  [ -f "$BUN_RUNNER" ] || return 0
  ! reuse_gate_step bun-all "$GATE_BUN_ALL" step_bun_schedules || return 0
  bun run "$BUN_RUNNER" --jobs "$CI_SCHED_JOBS" --only "$SLOW_PREFIX"
}
# TALOS_RACE_DENSE=1 for the bun tests of the nightly and the hostile nightly (CI_NIGHTLY/CI_HOSTILE are not exported to tests): the
# dense TOCTOU race in apps/bridge/test/review-memory.test.ts runs only then. Empty on a push run and on --full.
race_dense() { if [ "${CI_NIGHTLY:-}" = 1 ] || [ "${CI_HOSTILE:-}" = 1 ]; then echo 1; fi; }
step_bun_rest() {
  if [ -f "$BUN_RUNNER" ]; then
    ! reuse_gate_step bun-all "$GATE_BUN_ALL" step_bun_rest || return 0
    TALOS_RACE_DENSE="$(race_dense)" bun run "$BUN_RUNNER" --jobs "$CI_WORKERS" --skip "$SLOW_PREFIX"
  else pnpm test:bun; fi
}
# Chronos's own suite (apps/chronos), by Chronos's own runner: tests/run.sh runs each test file by itself, as Chronos has always run
# it (a bare `python3 -m unittest` in apps/chronos finds no test). Its tests wait on real clocks and processes, so it runs in the
# quiet hold. Python 3.9+, which Chronos needs: an older or missing python3 skips it with a line saying so, never a red. A commit
# from before apps/chronos has none. No CHRONOS_PR_BASE is set, so the test that scans a PR's range skips (a verdict that changed
# with where it ran). Its seconds go to $RESULTS/chronos.secs, a column of timings.tsv; the step's time is in the log as any step's.
step_chronos() {
  local t rc
  if [ ! -f apps/chronos/tests/run.sh ]; then
    echo "ci-local: the Chronos suite skipped: this commit has no apps/chronos"
    return 0
  fi
  if ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; then
    local have="python3 not found"
    ! command -v python3 > /dev/null || have="$(python3 --version 2>&1)"
    echo "ci-local: the Chronos suite skipped: python3 3.9 or newer is needed here ($have)"
    return 0
  fi
  t=$(date +%s)
  # 4 files at a time (tests/run.sh, CHRONOS_TEST_JOBS): they mostly sleep on real clocks, so side by side they end in about the
  # slowest one's time (530 s one at a time on the Mac, 12-11). A commit whose run.sh predates it ignores the setting.
  env -u CHRONOS_PR_BASE CHRONOS_TEST_JOBS="${CI_CHRONOS_JOBS:-4}" bash apps/chronos/tests/run.sh
  rc=$?
  echo "$(($(date +%s) - t))" > "$RESULTS/chronos.secs"
  return $rc
}
# the contract suite is a Vitest run of its own (apps/bridge): its tests go in check's per-test file too
step_contract() { pnpm --filter @talos-app/bridge test:contract --retry=0 --reporter=default --reporter="$ROOT/scripts/ci-test-results-vitest.ts" "$@"; }
# The sandbox workers test (scripts/sandbox-workers.test.ts): thread sessions end to end against the real relay, supervisor and
# bridge in a sandbox, only Claude Code faked. Linux only (the Mac's thread sessions are the Swift app's), and the test skips
# unless TALOS_SANDBOX_E2E=1, which is set on this one command and nowhere else. A skip must never pass in silence: the
# no-silent-skip reporter's count has to read "N of N ran" (N above 0), or the step is red. About 2 min of tests and 15 s of setup.
# A commit from before the test has none and says so.
step_sandbox_workers() {
  local out rc
  if [ "$(uname -s)" != Linux ]; then
    echo "ci-local: the sandbox workers test skipped: it runs on Linux only"
    return 0
  fi
  if [ ! -f scripts/sandbox-workers.test.ts ]; then
    echo "ci-local: the sandbox workers test skipped: this commit has no scripts/sandbox-workers.test.ts"
    return 0
  fi
  out="$(mktemp)"
  TALOS_SANDBOX_E2E=1 pnpm exec vitest run --project scripts scripts/sandbox-workers.test.ts --retry=0 --reporter=default --reporter="$ROOT/scripts/ci-no-silent-skip.ts" > "$out" 2>&1
  rc=$?
  cat "$out"
  { [ "$rc" = 0 ] && grep -qE "no-silent-skip: scripts/sandbox-workers.test.ts: ([1-9][0-9]*) of \1 ran" "$out"; } || rc=1
  rm -f "$out"
  return $rc
}

# One thing at a time where a test waits on real time. The contract suite and the schedules tests give a real bridge and the real
# Chronos CLI 3 seconds to answer, and every way of running them beside anything else failed on some run (docs/CI-LOCAL.md has
# the list). So each group, and each Swift job, holds the `suites` mutex: one at a time across all CI runs (slot 1), and while the quiet group runs no new gate starts (scripts/ci-local/locks.sh, ci_quiet_active).
# Each hold of the suites mutex leaves a marker when it was had (suites-quiet, suites-loud), and quiet-ok when the quiet group
# passed: check as a part tells "not tested" (a hold not had in time) from a red (job_check).
# A hostile run (CI_HOSTILE=1) goes on after a red suite so the later ones are looked at too (the job still fails); every other run
# stops at the first red one. Whatever is left out says so in the log, one line each, `NOT RUN: <suite> (<why>)`, and in the .notrun file
# beside the log: a report (scripts/ci-runner/alert.sh) lists the lines of that file, so a suite that never ran is never read as one that passed.
QUIET_STEPS="step_contract step_bun_schedules step_chronos step_sandbox_workers" QUIET_RED="step_contract, step_bun_schedules, step_chronos or step_sandbox_workers failed" LOUD_STEPS="step_bun_rest step_vitest step_corepack_install"
hostile_run() { [ "${CI_HOSTILE:-}" = 1 ]; }
not_run() { # not_run <log> <why> <suite...>: a line each in the log and in the .notrun file beside it, which a report reads alone
  # (a test that prints "NOT RUN: ..." is no suite left out). Control characters out, a line at most 300 characters, a file at most 200.
  local log="$1" why="$2" s line side="${1%.log}.notrun"
  shift 2
  for s in "$@"; do
    line="NOT RUN: $s ($why)"
    line="${line//[[:cntrl:]]/}"
    line="${line:0:300}"
    echo "$line" >> "$log"
    [ "$(wc -l < "$side" 2>/dev/null || echo 0)" -lt 200 ] && echo "$line" >> "$side"
  done
  return 0
}
CHECK_PRE="typecheck typecheck:mod lint notices:check" # the quick gates before the suites (pnpm <name>), and the audit after them
JOB_RED="" JOB_HELD=""
job_step() { # job_step <log> <name> <cmd...>: a step of a job that stops at its first red one (set JOB_RED="" first): the commands after a
  # red one are not run, and say so (NOT RUN). Always true: the job's verdict is [ -z "$JOB_RED" ].
  local log="$1" name="$2"
  shift 2
  if [ -n "$JOB_RED" ]; then not_run "$log" "$JOB_RED failed" "$name"; return 0; fi
  run "$log" "$@" || JOB_RED="$name"
  return 0
}
go_on_after_red() { hostile_run && [ -f "$RESULTS/suites-quiet" ]; } # a hostile run goes on after a red suite, but only if the quiet hold was had
quiet_why() { # quiet_why <log> <rc of the suites run so far>: sets QUIET_WHY, why the suites after them are left out when rc is red
  QUIET_WHY="a suite run here failed"
  if [ ! -f "$RESULTS/suites-quiet" ]; then # its hold was never had: none of its suites ran, and the Swift jobs must not wait for it
    QUIET_WHY="the suites lock was not had in time"
    : > "$RESULTS/quiet-done"
    [ "$2" = 0 ] || not_run "$1" "$QUIET_WHY" $QUIET_STEPS
  elif [ ! -f "$RESULTS/quiet-ok" ]; then QUIET_WHY="$QUIET_RED"; fi
}
suite_seq() { # suite_seq <log> <why a suite before these was red, or ""> <step...>: one after another; false if any was red
  local log="$1" bad="$2" rc=0 s
  shift 2
  [ -z "$bad" ] || rc=1
  for s in "$@"; do
    if [ -n "$bad" ] && ! hostile_run; then not_run "$log" "$bad" "$s"; continue; fi
    run "$log" "$s" || { rc=1; bad="${bad:-$s failed}"; }
  done
  return $rc
}
quiet_suites() {
  : > "$RESULTS/suites-quiet"
  ci_quiet_begin "$LOCKS" # no new gate starts while this runs (ci_mutex); its end is a row in logs/quiet-group.tsv
  suite_seq "$1" "" step_contract step_bun_schedules
  local rc=$?
  # Chronos's suite after them, whatever they said: a red contract suite must not hide a red Chronos test (or the other way round)
  run "$1" step_chronos || rc=1
  # and the sandbox workers test after that, for the same reason (Linux only: it says so and passes elsewhere)
  run "$1" step_sandbox_workers || rc=1
  ci_quiet_end "$LOCKS" "$rc"
  [ "$rc" != 0 ] || : > "$RESULTS/quiet-ok"
  : > "$RESULTS/quiet-done"
  return $rc
}
# the corepack variant is in the same hold (a second take of the mutex that was not had in time would read as a red), side by side
# with the other two: it runs the installer tests in a temp folder of its own (TMPDIR per run) and a corepack cache only it uses,
# so it shares nothing with Vitest or the bun suite, and it is ~80 s that no longer follow Vitest. A red part is named in the log
# by its own step line, and any red one turns the job red.
# check:personal (~110 s, warn-only) runs in the background from the start of the loud hold, never beside the quiet group (whose design
# is that nothing runs beside it), into a log of its own that is added to the job's log whole once the scan is waited on. Its
# warning and its place in the result are what they were when it ran first.
personal_start() { # personal_start <log>
  [ ! -f "$RESULTS/personal-started" ] || return 0
  : > "$RESULTS/personal-started"
  : > "$1.personal"
  warn_step check "$1.personal" "personal data found (a warning by default)" pnpm check:personal &
  PERSONAL_PID=$!
}
personal_wait() { # personal_wait <log>
  [ -n "${PERSONAL_PID:-}" ] || return 0
  wait "$PERSONAL_PID" 2> /dev/null
  PERSONAL_PID=""
  cat "$1.personal" >> "$1" && rm -f "$1.personal"
}
loud_suites() {
  : > "$RESULTS/suites-loud"
  personal_start "$1"
  local rc=0
  together "$1" step_bun_rest step_vitest step_corepack_install || rc=1
  personal_wait "$1"
  return $rc
}

# The parts of check that run on another machine (docs/CI-MACHINES.md, "check in three places"), posted as ci-part/<job> and
# folded into local-ci/check by the machine that runs check; and the report-only Linux job (report-ci/linux, Hestia). Each is a
# piece of today's check, run the same way: bridge-shard-K is half of the "rest" bridge files (test-parallel.ts --shard K/2, the
# commit's own runner; the main shell drops a shard part for a commit whose runner has no --shard), vitest is the root suite as
# step_vitest runs it. CI_PART_JOBS and CI_PART_WORKERS are the machine's own process and worker counts (its runner's .env).
# The plan's tools for each shard's machine (CI_SHARD_TOOLS), handed to the commit's runner when it knows --pile-tools: the same
# on every machine, so every machine deals the same piles.
# A plan whose piles have `macos` (a Linux machine takes a pile too) also hands the runner the bridge's macOS-only files
# (macos-only.sh, bun's lines, from the bridge folder), so no machine without macos is dealt one. Written once per run.
macos_list() {
  local f="${RESULTS:-.}/macos-only.bun"
  [ -s "$f" ] || { bash "$CI_LOCAL_LIB/macos-only.sh" . | sed -n 's#^bun apps/bridge/##p' > "$f.$$" && mv "$f.$$" "$f"; } || return 1
  echo "$f"
}
# A runner from before --macos-only does not know the tool `macos` (it exits 64 on it): it is not passed that tool, and a machine
# that is not a Mac refuses the pile (part_tools_ok), as it cannot tell which files are macOS-only.
runner_macos_ok() { grep -q -- '--macos-only' "$BUN_RUNNER" 2>/dev/null; }
# pile_args sets PILE_ARGS (an array: the macos list's path may hold a space, a spaced TMPDIR). Used as ${PILE_ARGS[@]+"${PILE_ARGS[@]}"}
# so an empty one is fine under set -u in bash 3.2.
pile_args() {
  local tools="${CI_SHARD_TOOLS:-}"
  PILE_ARGS=()
  [ -z "$tools" ] || ! grep -q -- '--pile-tools' "$BUN_RUNNER" 2>/dev/null || {
    runner_macos_ok || tools="$(printf '%s' "$tools" | sed -e 's/,macos//g' -e 's/macos,//g' -e 's/macos//g')"
    PILE_ARGS=(--pile-tools "$tools")
  }
  case "${CI_SHARD_TOOLS:-}" in *macos*) ! runner_macos_ok || PILE_ARGS+=(--macos-only "$(macos_list)") ;; esac
  return 0
}
part_tools_ok() { # part_tools_ok <log> <K>: this machine has every tool its pile needs, or the part is refused (an error)
  local need t
  case "${CI_SHARD_TOOLS:-}" in # before the no-pile-tools return: a runner that deals by size alone has no macOS rule either
    *macos*) if ! runner_macos_ok && [ "$(uname -s)" != Darwin ]; then
      echo "bridge-shard-$2 needs macOS, which $WHERE does not have (this commit's runner cannot tell which files need it); it runs on Lemnos" | tee -a "$1" > "$RESULTS/bridge-shard-$2.refused"
      return 1
    fi ;;
  esac
  pile_args
  [ ${#PILE_ARGS[@]} -gt 0 ] || return 0
  need="$(bun run "$BUN_RUNNER" --skip "$SLOW_PREFIX" --shard "$2/2" "${PILE_ARGS[@]}" --needs 2>>"$1")" || return 1
  for t in $need; do
    case "$t" in tmux) ! ci_tmux_ok || continue; t="tmux 3.2+" ;; macos) [ "$(uname -s)" != Darwin ] || continue; t=macOS ;; esac
    echo "bridge-shard-$2 needs $t, which $WHERE does not have; it runs on Lemnos" | tee -a "$1" > "$RESULTS/bridge-shard-$2.refused"
    return 1
  done
}
part_bridge_shard() { # part_bridge_shard <log> <K>
  setup_ok "$1" &&
  job_tmp "bridge-shard-$2" &&
  part_tools_ok "$1" "$2" &&
  pile_args &&
  TALOS_RACE_DENSE="$(race_dense)" run "$1" bun run "$BUN_RUNNER" --jobs "${CI_PART_JOBS:-$CI_WORKERS}" --skip "$SLOW_PREFIX" --shard "$2/2" ${PILE_ARGS[@]+"${PILE_ARGS[@]}"}
}
job_bridge-shard-1() { part_bridge_shard "$1" 1; }
job_bridge-shard-2() { part_bridge_shard "$1" 2; }
job_vitest() {
  local log="$1"
  setup_ok "$log" &&
  job_tmp vitest &&
  CI_VITEST_WORKERS="" CI_WORKERS="${CI_PART_WORKERS:-$CI_WORKERS}" run "$log" step_vitest # a part machine keeps its own count
}
# Real Linux (Hestia): report-only, on its 2 pinned cores. What skips on every Mac runs here: the supervisor's tests, the
# permission hook's fence and clean-shell cases (permission-hook.test.ts, about 70 s here) and the Linux secret store, plus
# history-corrupt.test.ts, and the WSL distro's own tests (windows-distro.test.ts, Vitest: its systemd and root fakes and
# launch.py run as root work on Linux only).
job_linux() {
  local log="$1"
  setup_ok "$log" &&
  job_tmp linux &&
  run "$log" bun run "$BUN_RUNNER" --jobs 2 --only test/supervisor/ &&
  run "$log" bun run "$BUN_RUNNER" --jobs 2 --only test/permission-hook.test.ts &&
  run "$log" bun run "$BUN_RUNNER" --jobs 2 --only test/secrets-store.test.ts &&
  run "$log" bun run "$BUN_RUNNER" --jobs 2 --only test/history-corrupt.test.ts &&
  run "$log" env TALOS_LINUX_LANE=1 pnpm exec vitest run --project scripts scripts/windows-distro.test.ts --retry=0 &&
  run "$log" step_linux_only_scripts
}
# The script tests that only run on Linux (they skip on every Mac, so CI on Lemnos never runs them): picked by their own skip
# condition, named in the log, and none may skip whole here (scripts/ci-no-silent-skip.ts). A change broke the shared heavy lock's
# timeout with every status green because nothing ran these (2026-11-14).
LINUX_ONLY_SCRIPTS_RE="runIf\(process\.platform === 'linux'|skipIf\(linuxOnly|skipIf\(!hasFlock|command -v flock|skipIf\(!existsSync\('/proc/"
linux_only_scripts() { grep -lE "$LINUX_ONLY_SCRIPTS_RE" scripts/*.test.ts 2>/dev/null | grep -vx 'scripts/windows-distro.test.ts' | sort; }
step_linux_only_scripts() {
  local files out rc
  files="$(linux_only_scripts | tr '\n' ' ')"
  echo "the script tests that skip on macOS, run here: ${files:-none}"
  [ -n "$files" ] || return 0
  out="$(mktemp)"
  # shellcheck disable=SC2086 # file names, one word each
  pnpm exec vitest run --project scripts $files --retry=0 --reporter=default --reporter="$ROOT/scripts/ci-no-silent-skip.ts" > "$out" 2>&1
  rc=$?
  cat "$out"
  # These files skip nothing on Linux (their skips are all "not on a Mac" or "no flock"): one test skipped here is a condition
  # gone wrong or a tool missing on this box, and a file with no count line never ran. Either fails the step.
  local f line bad=""
  for f in $files; do
    line="$(grep -m1 "^no-silent-skip: $f: " "$out")"
    case "$line" in
      '') bad="$bad $f (no count: it never ran)" ;;
      *": "*" of "*" ran")
        local ran all
        ran="$(printf '%s' "$line" | sed -E 's/.*: ([0-9]+) of ([0-9]+) ran$/\1/')"
        all="$(printf '%s' "$line" | sed -E 's/.*: ([0-9]+) of ([0-9]+) ran$/\2/')"
        [ "$ran" = "$all" ] && [ "$all" -gt 0 ] || bad="$bad $f ($ran of $all ran)"
        ;;
    esac
  done
  if [ -n "$bad" ]; then
    echo "skipped on this Linux box:$bad"
    rc=1
  fi
  rm -f "$out"
  return $rc
}

# report-ci/fast: typecheck, lint and the unit tests (every Vitest project but scripts/, the CI and install suites) that the change
# since check's last pass can reach (vitest --changed, by imports; a change to package.json or the Vitest config reruns all of
# them), so a push gets an answer in about 3 minutes while the five jobs run. With no such pass (a rerun, --full, none in reach)
# it runs typecheck and lint only: every unit test took 470 s on 2 workers at nice 15 on a loaded Mac, a second copy of check's. It is not one of the five (the verdict ignores report-ci/*) and adds
# nothing to them: check runs all of it again. It costs the run little: it takes no mutex and no slot of its own (it never
# waits for the suites, and never holds them up), every step runs at nice 15 so the run's own jobs come first for the CPU, and
# Vitest gets CI_FAST_WORKERS workers (2). The install and build are the run's one setup.
job_fast() {
  local log="$1"
  setup_ok "$log" &&
  job_tmp fast &&
  run "$log" nice -n 15 pnpm typecheck &&
  run "$log" nice -n 15 pnpm lint || return 1
  # Without check's last pass (a rerun, --full, none in reach) the unit tests would be a second full copy of check's own, beside
  # its suites: typecheck and lint only. With it, no retry, as in check (step_vitest).
  if [ -z "$FAST_BASE" ]; then echo "no pass of check to compare with: typecheck and lint only" >> "$log"; return 0; fi
  run "$log" nice -n 15 pnpm exec vitest run --project protocol --project testkit --project integrations --project relay \
    --project web --project mobile --maxWorkers="${CI_FAST_WORKERS:-2}" --changed "$FAST_BASE" \
    --retry=0 --reporter=default --reporter="$ROOT/scripts/ci-flake-vitest.ts"
}

# local-ci/quick (nightly-ci/quick under the nightly): `ci-local.sh --quick`, what a push gets in place of the five jobs when the
# repository variable CI_PUSH_MODE is quick (docs/CI-LOCAL.md, "--quick"). job_fast's steps (typecheck, lint, the unit tests the change
# since the nearest passed quick or full check can reach, all of them with none), plus the mod plugin's typecheck, the personal-data scan and the size budget. It takes no
# heavy lock and no mutex, goes to no other machine, and is not one of the five: a pass of it never moves green, a failure of it is a
# red main (ci-runner.sh ci_classify, gate-push.sh red_verdict). Steps stop at the first red one; the ones after it say NOT RUN.
job_quick() {
  local log="$1"
  setup_ok "$log" typecheck typecheck:mod lint unit-tests size &&
  job_tmp quick || return 1
  JOB_RED=""
  warn_step quick "$log" "personal data found (a warning by default)" pnpm check:personal
  job_step "$log" typecheck pnpm typecheck
  job_step "$log" typecheck:mod pnpm typecheck:mod
  job_step "$log" lint pnpm lint
  # The unit tests (job_fast's projects): the ones the change since the nearest passed quick or full check can reach, and with no such
  # base (none in 30 commits, a rerun, GitHub unreadable) ALL of them. They are never left out: a pass here means they passed.
  local base=(--changed "$QUICK_BASE")
  if [ -z "$QUICK_BASE" ]; then base=(); echo "no earlier passed quick or full check to compare with: the WHOLE unit run" >> "$log"; fi
  job_step "$log" unit-tests pnpm exec vitest run --project protocol --project testkit --project integrations --project relay \
    --project web --project mobile --maxWorkers="${CI_FAST_WORKERS:-2}" ${base[@]+"${base[@]}"} \
    --retry=0 --reporter=default --reporter="$ROOT/scripts/ci-flake-vitest.ts"
  job_step "$log" size pnpm exec vitest run --retry=0 --project scripts scripts/size-budget.test.ts
  [ -z "$JOB_RED" ]
}

# check as a part (CI_STATUS_PREFIX ci-part or report-ci: Titan's check-titan job, docs/CI-MACHINES.md, "check on Titan"): what
# kept it from testing is "not tested" (an error, which Lemnos takes back and runs itself), never a red: a failed setup, or the
# suites mutex not had in time. A red test, typecheck or lint is a red as ever.
check_part() { [ "${CI_STATUS_PREFIX:-local-ci}" != local-ci ]; }
job_check() {
  local log="$1"
  # CI_CHECK_PART_REFUSE=1 (a manual dispatch only): the part says "not tested" at once, so Lemnos's take-back can be proved
  # on demand. Ignored for local-ci/check: Lemnos's own check never refuses.
  if check_part && [ "${CI_CHECK_PART_REFUSE:-0}" = 1 ]; then
    echo "not tested: forced (CI_CHECK_PART_REFUSE=1, a manual dispatch)" | tee -a "$log" > "$RESULTS/check.refused"
    return 1
  fi
  if ! setup_ok "$log" $CHECK_PRE $QUIET_STEPS $LOUD_STEPS audit; then
    ! check_part || echo "not tested: setup failed on $WHERE" | tee -a "$log" > "$RESULTS/check.refused"
    return 1
  fi
  job_tmp check || return 1
  if [ -n "${CI_CHECK_PART:-}" ]; then check_with_part "$log"; else check_today "$log"; fi
}
# Today's check, step for step: also what a take-back runs (check_with_part).
check_today() {
  local log="$1" rc=0 bad="" s
  for s in $CHECK_PRE; do
    if [ -n "$bad" ]; then not_run "$log" "pnpm $bad failed" "$s"; continue; fi
    run "$log" pnpm "$s" || { rc=1; bad="$s"; }
  done
  local pre_ok=0
  [ "$rc" != 0 ] || pre_ok=1
  if [ "$rc" != 0 ]; then suites_not_run "$log" "pnpm $bad failed"; fi
  if [ "$rc" = 0 ]; then
    suites_then_audit "$log" || rc=1
    # the quiet hold never had, or the quiet group passed and the loud hold never had (a heavy run took the lock in between)
    if [ "$rc" != 0 ] && check_part && { [ ! -f "$RESULTS/suites-quiet" ] ||
      { [ -f "$RESULTS/quiet-ok" ] && [ ! -f "$RESULTS/suites-loud" ]; }; }; then
      echo "not tested: the suites lock was not had in time on $WHERE" | tee -a "$log" > "$RESULTS/check.refused"
    fi
  fi
  # The nightly's second look, after the suites and the audit so that a red one never hides them: the typecheck is tsgo by default
  # (scripts/typecheck.mjs), and one tsc pass a day shows a checker difference within a day. It turns the nightly red.
  if [ "$pre_ok" = 1 ] && [ "${CI_NIGHTLY:-}" = 1 ]; then
    for s in typecheck typecheck:mod; do
      TALOS_TYPECHECK=tsc run "$log" pnpm "$s" || { rc=1; echo "FAILED: pnpm $s (tsc, the nightly's second look)" >> "$log"; break; }
    done
  fi
  # the scan ran beside the loud suites (personal_start); a run that never reached them (a red gate or quiet suite, a lock not had)
  # still scans, here, so the warning is never skipped
  [ -f "$RESULTS/personal-started" ] || warn_step check "$log" "personal data found (a warning by default)" pnpm check:personal
  # with parts on other machines (CI_REMOTE_PARTS) their tests are not here: the file says which, so a shadow join knows
  local elsewhere=""
  if [ -f "$RESULTS/parts-wanted" ]; then
    elsewhere="$(while read -r p m; do grep -qx "$p" "$RESULTS/parts-taken" 2>/dev/null || printf '%s:%s ' "$p" "$m"; done < "$RESULTS/parts-wanted")"
  fi
  # the bridge suite reused from the gate (reuse_gate_step) ran no test here: its per-test file says so, as for a part elsewhere
  if [ -s "$(reuse_file)" ] && cut -f1 "$(reuse_file)" | grep -qx bun-all; then
    for _p in bridge-shard-1 bridge-shard-2; do case " $elsewhere" in *" $_p:"*) ;; *) elsewhere="$elsewhere $_p:gate" ;; esac; done
  fi
  # shellcheck disable=SC2086 # <part>:<machine> words, one argument each
  check_tests_file "$log" $elsewhere
  return "$rc"
}
# every test that ran, red or green, partway or whole (scripts/ci-test-results.ts): Titan's part and Lemnos's check compare it
check_tests_file() { # check_tests_file <log> [<part>:<machine> ...]
  local log="$1"
  shift
  run "$log" bun "$ROOT/scripts/ci-test-results.ts" "$CI_TEST_RESULTS_DIR" "$LOGS/$SHORT-check-tests.tsv" "$SHA" "$WHERE" "$@" ||
    echo "warning: no per-test file (scripts/ci-test-results.ts failed)" >> "$log"
}

# The suites decide the job. The audit always runs after them and only warns: an advisory, or the registry being down, says
# nothing about this commit's code, and a red test must not hide an advisory. It looks at high and critical advisories only.
# ---------- check's parts on other machines (docs/CI-MACHINES.md, "check in three places") ----------
# When the run was given parts (RESULTS/parts-wanted, "<part> <machine>" lines, written by the main shell, which keeps
# RESULTS/part-state-<part> up to date: pass, fail, working, gone), the quiet group and the loud group are one hold of the
# suites mutex: at its end the first look takes every part that is gone (its machine never picked it up, or ended without an
# answer) and runs it here. The second look waits, without the mutex, up to CI_PART_WAIT (120 s) for
# the parts still working, then takes those too. A part that failed on its machine fails check.
PARTS="bridge-shard-1 bridge-shard-2 vitest"
part_state() { cat "$RESULTS/part-state-$1" 2>/dev/null || echo gone; }
part_label() { case "$1" in bridge-shard-*) echo "shard ${1#bridge-shard-}" ;; *) echo "$1" ;; esac; }
part_machine() { awk -v p="$1" '$1 == p { print $2 }' "$RESULTS/parts-wanted"; }
# ---------- a part queued for a lock on its own machine (docs/CI-MACHINES.md, "A part queued for a lock") ----------
# The part says it waits: its pending status reads "waiting for lock: <n>s on <machine> (beat <b>s): <what>", posted again at each
# beat with <n> grown, and "running on <machine>" once it has the lock. The run that folds the part (the main shell, with the token,
# polls it) reads that as a state of its own, "queued <total> <what>": alive, so the part's answer wait does not run while it lasts (the
# folding loops add that time to their deadline). <total> is every wait of the part so far: the <n> of the one going on and of each
# that ended (a "running on" between, or a lower <n> than the last look), because check holds the suites lock twice and a part
# may queue for each. Past CI_PART_LOCK_WAIT_MAX of <total> the state is "stuck <total> <what>" and the part is taken back at once.
# The cap is shorter than the part's job may run (ci-runner.yml: scripts/ci-runner.test.ts checks that the part's run step, its job and
# Lemnos's own run step outlast it), or GitHub would stop the part first and Lemnos would only ever see "gone". The heartbeat is the
# words changing between two polls: unchanged for longer than the part's own beat (<b>, from its words, 10 to 300 s: Lemnos reads no
# beat setting of its own) plus a poll and 30 s, or CI_PART_BEAT_STALE seconds, it is gone and the part counts as only working.
# No clock of the other machine is read. Every number read in arithmetic goes through 10#: "08" is eight, not a bad octal.
CI_PART_LOCK_WAIT_MAX="${CI_PART_LOCK_WAIT_MAX:-2700}"
# Titan's pile 1 (the part whose machine is titan-shard) has a shorter cap of its own: it shares Titan's heavy lock with the other
# check jobs there, and Lemnos finishes the same pile in about that time, so a pile that queued longer is taken back (not a new lock).
part_lock_cap() { case "$1" in titan-shard) echo 600 ;; *) echo "$CI_PART_LOCK_WAIT_MAX" ;; esac; } # <machine>
PART_LOCK_SAYS="waiting for lock: "
part_beat_secs() { echo $((10#${CI_PART_BEAT:-30})); } # the part's beat: never under 10 s (ci-local.sh refuses it). Tests replace this function, never set a lower knob
part_beat_post() { # the part's side, once a second from the main shell: a pending status for each job still running that waits for a lock
  local j f since last what n now beat b fresh="${CI_POLL%.*}"
  [ "$STATUS" = 1 ] && [ "${CI_STATUS_PREFIX:-local-ci}" = ci-part ] || return 0
  # Nothing to look at (no job writes a lock wait, none has a wait posted): no $(...) at all, once a second for the whole run. Each
  # one is a moment where a cancel's trap can be lost (the main loop, after its done).
  for j in $WAITING; do { [ -e "$RESULTS/$j.lockwait" ] || [ -e "$RESULTS/$j.beat" ]; } && break; j=""; done
  [ -n "${j:-}" ] || return 0
  # two statements, never `now=$(...) beat="$(...)"`: a TERM that lands in the first $(...) of one assignment list makes bash 5.2 run
  # the trap inside the second one's parse, where it fails, and the whole loop the call is in is cut off (the main loop, after its done)
  now=$(date +%s)
  beat="$(part_beat_secs)"
  fresh=$((2 * 10#${fresh:-0})) && [ "$fresh" -ge 30 ] || fresh=30
  for j in $WAITING; do # the jobs that have not been reported: a job killed in its wait leaves no result file, and its failure is the last word
    f="$RESULTS/$j.lockwait" b="$RESULTS/$j.beat"
    # a beat of the job's own older than two of its polls (30 s at least) is a wait that ended some other way (a killed step): no wait
    if IFS=$'\t' read -r since last what 2>/dev/null < "$f" && [[ "$since" =~ ^[0-9]+$ && "$last" =~ ^[0-9]+$ ]] && [ $((now - last)) -le "$fresh" ]; then
      n=$((now - since))
      # a short wait posts nothing (two statuses for each second of queue); a long one, one a beat
      [ "$n" -ge "$beat" ] && [ $((now - $(cat "$b" 2>/dev/null || echo 0))) -ge "$beat" ] || continue
      ci_post_status "$SLUG" "$SHA" "$j" pending "$(printf '%s%ss on %s (beat %ss): %s' "$PART_LOCK_SAYS" "$n" "$WHERE" "$beat" "$what" | cut -c1-140)" "${CI_STATUS_URL:-}" || true
      echo "$now" > "$b"
    elif [ -f "$b" ]; then # it posted a wait, and the wait is over
      rm -f "$b"
      ci_post_status "$SLUG" "$SHA" "$j" pending "running on $WHERE" "${CI_STATUS_URL:-}" || true
    fi
  done
}
wait_cut() { # wait_cut <what was waited for>: a wait was cut off, so it never got what it waited for: ended as cancelled, never gone on from
  # Bash 5.2 can run an INT or TERM trap that comes due while the shell is parsing a $(...) in the middle of that parse; the trap
  # then fails ("unexpected EOF while looking for matching `)'": no cancelled marker, no exit 130) and the same error cuts off the
  # command it was in, and the script goes on after it: past the wait for a slot with none, past the wait for the commit's lock
  # without it, or (the main loop) as if every job had ended (an "all green" with jobs unreported, and a record settled as "ended
  # before this job reported"). An error in the wait's own steps cuts it the same way. Say so as the trap would have (the record,
  # when the run has one, and 130), and never go on.
  echo "::error::ci-local: the wait for $1 was cut off (a stop whose trap the shell lost, or an error in the loop); ending as cancelled" >&2
  [ -z "$RUN_DIR" ] || { : > "$RUN_DIR/cancelled"; } 2>/dev/null
  exit 130
}
wait_cut_off() { wait_cut "the jobs, with${WAITING} unreported,"; } # the main loop is over with jobs still unreported (WAITING)
wait_cut_unless() { # wait_cut_unless <lock> <what waited for>: right after a wait, this run must own the lock the wait was for, and have
  # it in CI_HELD (the last thing ci_lock_try does: a take cut off before it is not whole, and its cleanup would not know it)
  local o="" # read, not $(cat), and a case, not a grep: the check itself has no $(...) for a stop to cut (see wait_cut)
  IFS= read -r -d '' o < "$1/owner" 2>/dev/null
  [ "$o" = "$CI_ME" ] || wait_cut "$2"
  case $'\n'"$CI_HELD" in *$'\n'"$1"$'\n'*) ;; *) wait_cut "$2" ;; esac
}
part_lock_ended() { # part_lock_ended <seen file>: the wait it last saw is over: its seconds join the part's total, and the next wait starts clean
  local seen n
  [ -f "$1" ] || return 0
  seen="$(cat "$1")" n="${seen%%s on *}" n="${n#"$PART_LOCK_SAYS"}"
  case "$n" in '' | *[!0-9]*) ;; *) echo $((10#$(cat "$1.done" 2>/dev/null || echo 0) + 10#$n)) > "$1.done" ;; esac
  rm -f "$1"
}
part_lockwait() { # part_lockwait <its rows: "state<TAB>description", newest first> <seen file> [machine]: "queued <total> <what>", "stuck <total> <what>" or "working"
  local top desc n b what rest tail now seen last stale poll="${CI_PART_POLL:-30}" sn total
  top="$(printf '%s\n' "$1" | head -1)"
  case "$top" in "pending"$'\t'"$PART_LOCK_SAYS"*) ;; *) part_lock_ended "$2"; echo working; return 0 ;; esac
  desc="${top#pending$'\t'$PART_LOCK_SAYS}"
  n="${desc%%s on *}" rest="${desc#*s on }" b=30
  case "$n" in '' | *[!0-9]*) echo working; return 0 ;; esac
  if [[ "$rest" == *" (beat "*"s): "* ]]; then
    tail="${rest#* (beat }" b="${tail%%s): *}" what="${tail#*s): }"
    case "$b" in '' | *[!0-9]*) b=30 ;; *) b=$((10#$b)); [ "$b" -ge 10 ] || b=10; [ "$b" -le 300 ] || b=300 ;; esac
  else what="${rest#*: }"; fi
  now=$(date +%s)
  seen="$(cat "$2" 2>/dev/null)"
  sn="${seen%%s on *}"
  # a lower <n> than the last look: the wait before it ended, and another has begun
  case "$sn" in '' | *[!0-9]*) ;; *) if [ $((10#$n)) -lt $((10#$sn)) ]; then part_lock_ended "$2"; seen=""; fi ;; esac
  if [ "${seen%%$'\t'*}" = "$desc" ]; then last="${seen##*$'\t'}"; else last=$now; printf '%s\t%s\n' "$desc" "$now" > "$2"; fi
  poll="${poll%.*}"
  stale="${CI_PART_BEAT_STALE:-$((b + 10#${poll:-0} + 30))}" # the part's beat, a poll to see it, and 30 s of slack
  [ $((now - last)) -le "$stale" ] || { echo working; return 0; } # its words did not change: nobody beats
  total=$((10#$(cat "$2.done" 2>/dev/null || echo 0) + 10#$n))
  if [ "$total" -gt "$(part_lock_cap "${3:-}")" ]; then echo "stuck $total $what"; else echo "queued $total $what"; fi
}
part_stuck_why() { # part_stuck_why <"stuck <total> <what>"> <machine>: for the log and the status of the take-back
  local _ n what
  read -r _ n what <<< "$1"
  echo "waiting for a lock on $2 for ${n}s in all, over its queue cap ($(part_lock_cap "$2")s): $what"
}
step_bun_shard1() { pile_args; TALOS_RACE_DENSE="$(race_dense)" bun run "$BUN_RUNNER" --jobs "$CI_WORKERS" --skip "$SLOW_PREFIX" --shard 1/2 ${PILE_ARGS[@]+"${PILE_ARGS[@]}"}; }
step_bun_shard2() { pile_args; TALOS_RACE_DENSE="$(race_dense)" bun run "$BUN_RUNNER" --jobs "$CI_WORKERS" --skip "$SLOW_PREFIX" --shard 2/2 ${PILE_ARGS[@]+"${PILE_ARGS[@]}"}; }
parts_here() { # parts_here <log> <part...>: those parts side by side, here
  local log="$1" steps=() s1=0 s2=0 p
  shift
  JOB_HELD=1 # started: the lock around it (parts_second_look) was had
  for p in "$@"; do case "$p" in bridge-shard-1) s1=1 ;; bridge-shard-2) s2=1 ;; vitest) steps+=(step_vitest) ;; esac; done
  # both halves, or a commit whose runner cannot split: the whole rest, as today
  if [ "$s1$s2" = 11 ] || { [ "$s1$s2" != 00 ] && ! grep -q -- '--shard' "$BUN_RUNNER" 2>/dev/null; }; then steps+=(step_bun_rest)
  elif [ "$s1" = 1 ]; then steps+=(step_bun_shard1)
  elif [ "$s2" = 1 ]; then steps+=(step_bun_shard2); fi
  [ ${#steps[@]} -gt 0 ] || return 0
  together "$log" "${steps[@]}"
}
quiet_and_parts() { # under the suites mutex: the quiet group, then the first look
  local log="$1" here=() p bad="" rc=0
  quiet_suites "$log" || rc=1
  if [ "$rc" != 0 ] && ! hostile_run; then not_run "$log" "$QUIET_RED" step_corepack_install; return 1; fi
  for p in $PARTS; do
    if [ -z "$(part_machine "$p")" ] || [ "$(part_state "$p")" = gone ]; then here+=("$p"); fi
  done
  # a commit whose runner cannot split runs the whole rest for either half: both halves are then done here
  if ! grep -q -- '--shard' "$BUN_RUNNER" 2>/dev/null && printf '%s\n' ${here[@]+"${here[@]}"} | grep -q '^bridge-shard-'; then
    for p in bridge-shard-1 bridge-shard-2; do printf '%s\n' ${here[@]+"${here[@]}"} | grep -qx "$p" || here+=("$p"); done
  fi
  printf '%s\n' ${here[@]+"${here[@]}"} > "$RESULTS/parts-taken"
  personal_start "$log" # after the quiet group, as in loud_suites
  parts_here "$log" ${here[@]+"${here[@]}"} || { rc=1; bad="the parts run here failed"; }
  suite_seq "$log" "$bad" step_corepack_install || rc=1
  personal_wait "$log"
  return $rc
}
parts_not_run() { # parts_not_run <log> <why>: the parts nobody here took or looked at, because an earlier suite was red
  local log="$1" p m
  for p in $PARTS; do
    grep -qx "$p" "$RESULTS/parts-taken" 2>/dev/null && continue
    m="$(part_machine "$p")"
    not_run "$log" "$2${m:+; it runs on $m and its result is not read here}" "$p"
  done
}
parts_second_look() { # without the mutex: wait for the parts still working, take the late ones, then fold the answers in
  # Each part has its own wait: CI_PART_WAIT from the start, and the seconds that part spent queued for a lock on its machine (above)
  # added to it. One shard's queue is never another's time. (bash 3.2: parallel arrays, no associative one.)
  local log="$1" start late=() slow=() p m st where="" bad="" now prev i todo=() extra=() todo2=() extra2=()
  start=$(date +%s) prev=$start
  ci_fold_wait "$RESULTS" check # waiting for parts on other machines: no heavy step of this job until one is taken here (turn.sh)
  for p in $PARTS; do
    [ -n "$(part_machine "$p")" ] && ! grep -qx "$p" "$RESULTS/parts-taken" || continue
    todo+=("$p") extra+=(0)
  done
  while [ ${#todo[@]} -gt 0 ]; do
    now=$(date +%s) todo2=() extra2=()
    for i in "${!todo[@]}"; do
      p="${todo[$i]}" st="$(part_state "${todo[$i]}")"
      case "$st" in queued*) extra[i]=$((extra[i] + now - prev)) ;; esac
      case "$st" in
        pass | fail) continue ;;
        stuck*) late+=("$p"); echo "ci-local: taking $p: $(part_stuck_why "$st" "$(part_machine "$p")")" >> "$log" ;;
        working | queued*) if [ "$now" -lt $((start + 10#${CI_PART_WAIT:-120} + extra[i])) ]; then todo2+=("$p") extra2+=("${extra[$i]}"); continue; fi # 10#: "08" is eight seconds, not a bad octal
          late+=("$p"); slow+=("$p") ;;
        *) late+=("$p"); slow+=("$p") ;;
      esac
      echo "$p" >> "$RESULTS/parts-taken"
    done
    prev=$now
    todo=(${todo2[@]+"${todo2[@]}"}) extra=(${extra2[@]+"${extra2[@]}"})
    [ ${#todo[@]} -eq 0 ] || sleep 1
  done
  if [ ${#late[@]} -gt 0 ]; then
    ci_fold_resume "$RESULTS" check "$LOCKS" # taken here: heavy work again, the turn first
    [ ${#slow[@]} -eq 0 ] || echo "ci-local: taking ${slow[*]}: no answer within ${CI_PART_WAIT:-120}s" >> "$log"
    JOB_HELD=""
    run "$log" ci_mutex "$LOCKS" suites parts_here "$log" "${late[@]}" || {
      [ -n "$JOB_HELD" ] || not_run "$log" "the suites lock was not had in time" "${late[@]}" # the late parts never ran here
      return 1
    }
  else ci_fold_end "$RESULTS" check; fi
  # where each part ran, for the status text; a part red on its machine fails check
  for m in $(awk '{ print $2 }' "$RESULTS/parts-wanted" | awk '!seen[$0]++'); do
    local mine=""
    for p in $PARTS; do
      [ "$(part_machine "$p")" = "$m" ] && ! grep -qx "$p" "$RESULTS/parts-taken" || continue
      mine="${mine:+$mine and }$(part_label "$p")"
      [ "$(part_state "$p")" != fail ] || bad="${bad:-$(part_label "$p" | sed 's/^shard/bridge shard/') failed on $m; see its run}"
    done
    [ -z "$mine" ] || where="${where:+$where, }$mine on $m"
  done
  for p in $PARTS; do
    m="$(part_machine "$p")"
    [ -n "$m" ] && grep -qx "$p" "$RESULTS/parts-taken" || continue
    where="${where:+$where, }$(part_label "$p") here: $m did not answer"
  done
  printf '%s\n' "$where" > "$RESULTS/check.where"
  if [ -n "$bad" ]; then echo "$bad" | tee -a "$log" > "$RESULTS/check.why"; return 1; fi
}
suites_not_run() { # suites_not_run <log> <why>: a red quick gate: no suite, no part and no audit ran (the loud suites run on the parts' machines)
  if [ -f "$RESULTS/parts-wanted" ]; then
    not_run "$1" "$2" $QUIET_STEPS step_corepack_install
    parts_not_run "$1" "$2"
  else not_run "$1" "$2" $QUIET_STEPS $LOUD_STEPS; fi
  not_run "$1" "$2" audit
}
suites_then_audit() {
  local log="$1" rc=0
  if [ -f "$RESULTS/parts-wanted" ]; then
    run "$log" ci_mutex_all "$LOCKS" suites quiet_and_parts "$log" || rc=1
    quiet_why "$log" "$rc"
    if [ "$rc" = 0 ] || go_on_after_red; then parts_second_look "$log" || rc=1
    else
      [ -f "$RESULTS/suites-quiet" ] || not_run "$log" "$QUIET_WHY" step_corepack_install # the hold was never had: quiet_and_parts never ran
      parts_not_run "$log" "$QUIET_WHY"
    fi
  else
    run "$log" ci_mutex_all "$LOCKS" suites quiet_suites "$log" || rc=1
    quiet_why "$log" "$rc"
    if [ "$rc" = 0 ] || go_on_after_red; then
      run "$log" ci_mutex "$LOCKS" suites loud_suites "$log" || rc=1
      [ -f "$RESULTS/suites-loud" ] || not_run "$log" "the suites lock was not had in time" $LOUD_STEPS
    else not_run "$log" "$QUIET_WHY" $LOUD_STEPS; fi
  fi
  warn_step check "$log" "a high or critical advisory, or the registry did not answer" pnpm audit --prod --audit-level high
  return "$rc"
}

# ---------- check on Titan (CI_CHECK_PART; docs/CI-MACHINES.md, "check on Titan") ----------
# CI_TITAN_CHECK=on: Titan's Linux runner runs the whole check as ci-part/check (its job named CI_CHECK_PART). Here check runs
# only the tests that mean something on macOS alone (scripts/ci-local/macos-only.sh: Titan's Linux skips them), under the
# suites mutex, then folds the part in, the way browser folds its e2e part: its green or red is check's. It takes the whole of
# today's check back (check_today, exactly) when the part refused or said "not tested" (an error under its own link), its job
# ended without an answer, or it has none CI_CHECK_WAIT seconds after this run's other jobs end; the status then says so. The
# main shell polls the part into $RESULTS/check-part-state (this job has no token). The subset is this run's quiet group: it
# runs alone beside the Swift jobs' and browser's heavy steps, never at the same time. They wait for quiet-done (wait_for_job
# check quiet-done), written when the subset has ended, pass or fail: its tests give a real bridge a 20 s limit, and beside a
# Swift build and Playwright (load 40-60 on 18 cores) they timed out across unrelated files (docs/CI-LOCAL.md, "The macOS-only
# subset and the machine's load"). Its cost: the Swift jobs start when it ends (about 6 min) and are shorter by about as much.
step_macos_subset() { # each file through check's own runner (scripts/ci-local/macos-only.sh), with check's env and reporters,
  # so its per-test file has them. The bun files: one test-parallel call per file (its --only takes one prefix), the schedules
  # files first, one at a time and alone (as the quiet group runs them), then the rest CI_WORKERS at a time. Then the Vitest
  # files in one run (step_vitest), and the contract files (step_contract, run in apps/bridge: its paths from there, or its
  # filter matches nothing and --passWithNoTests passes it); --passWithNoTests: KIT_SKIP may leave out them all.
  local list bun vitest contract rc=0 f
  JOB_HELD=1 # started: the suites lock around it (check_with_part) was had
  list="$(bash "$CI_LOCAL_LIB/macos-only.sh" .)" || { echo "the macOS-only tests could not be listed"; return 1; }
  macos_pick() { printf '%s\n' "$list" | awk -v r="$1" '$1 == r { print $2 }'; }
  bun="$(macos_pick bun | sed 's#^apps/bridge/##')" vitest="$(macos_pick vitest)" contract="$(macos_pick contract | sed 's#^apps/bridge/##')"
  echo "the macOS-only tests, here: $(printf '%s' "$list" | awk '{ print $2 }' | tr '\n' ' ')"
  subset_load start
  if [ -n "$bun" ] && [ -f "$BUN_RUNNER" ]; then
    for f in $(printf '%s\n' "$bun" | grep "^$SLOW_PREFIX"); do TALOS_RACE_DENSE="$(race_dense)" bun run "$BUN_RUNNER" --jobs 1 --only "$f" || rc=1; done
    printf '%s\n' "$bun" | { grep -v "^$SLOW_PREFIX" || true; } | TALOS_RACE_DENSE="$(race_dense)" xargs -P "$CI_WORKERS" -I{} bun run "$BUN_RUNNER" --jobs 1 --only {} || rc=1
  fi
  subset_load "after the bun files"
  # shellcheck disable=SC2086 # file names, one word each
  [ -z "$vitest" ] || step_vitest --passWithNoTests $vitest || rc=1
  # shellcheck disable=SC2086
  [ -z "$contract" ] || step_contract --passWithNoTests $contract || rc=1
  step_corepack_install || rc=1 # here, on a Mac: the pnpm a user's Mac has
  subset_load end
  return $rc
}
subset_load() { # subset_load <when>: the machine's load averages (1, 5, 15 minutes) in the log, to read the subset's own load later
  echo "subset load $1: $(LC_ALL=C uptime | sed 's/.*load averages*: //')" # scripts/ci-subset-report.ts reads these lines
}
others_done() { # every other job of this run has ended (its result is there, or its group is gone)
  local j g
  for j in "${WANT[@]}"; do
    [ "$j" != check ] && [ ! -f "$RESULTS/$j" ] || continue
    g="$(cat "$RESULTS/$j.group" 2>/dev/null)"
    [ -n "$g" ] && ! kill -0 "$g" 2>/dev/null || return 1 # not started yet, or still going
  done
}
check_with_part() {
  local log="$1" m="$CI_CHECK_PART" deadline=0 first st why lost="did not answer" now prev poll="${CI_PART_POLL:-30}"
  local subset_rc=0
  JOB_HELD=""
  # the heavy lane (release, --full and nightly runs) around the subset only, outside the suites lock (the lane is the outermost lock a job
  # takes): another run's desktop never overlaps it (LANE-SUBSET). Let go of before the wait for the part below, never held while waiting on Titan.
  run "$log" lane_wrap check "$log" ci_mutex_all "$LOCKS" suites step_macos_subset || subset_rc=1
  [ "$subset_rc" = 0 ] || [ -n "$JOB_HELD" ] || [ -e "$RESULTS/check.lanefail" ] || not_run "$log" "the suites lock was not had in time" step_macos_subset
  : > "$RESULTS/quiet-done" # the Swift jobs go now, whatever the subset said
  if [ "$subset_rc" != 0 ]; then
    echo "the macOS-only tests failed here (or their lock was not had in time); see the log" > "$RESULTS/check.why"
    not_run "$log" "its result was not read here" "check on $m"
    check_tests_file "$log" "check:$m"
    return 1
  fi
  # the wait counts from when the other jobs end, and from the main shell's first reading of the part (up to 60 s, or two of
  # its polls), so a short wait still sees an answer that is already there
  poll="${poll%.*}"
  first=$(($(date +%s) + (2 * ${poll:-0} > 60 ? 2 * ${poll:-0} : 60)))
  ci_fold_wait "$RESULTS" check # from here until the part answers or is taken back, no heavy step of this job is going (turn.sh)
  prev=$(date +%s)
  while :; do
    st="$(cat "$RESULTS/check-part-state" 2>/dev/null)"
    now=$(date +%s)
    case "$st" in queued*) [ "$deadline" = 0 ] || deadline=$((deadline + now - prev)) ;; esac # queued for a lock on its machine: not counted
    prev=$now
    if [ "$deadline" = 0 ] && { [ -n "$st" ] || [ "$(date +%s)" -ge "$first" ]; } && others_done; then
      deadline=$(($(date +%s) + 10#$CI_CHECK_WAIT))
    fi
    case "$st" in
      pass) ci_fold_end "$RESULTS" check; echo "check on $m, macOS-only tests here" > "$RESULTS/check.where"; echo "check passed on $m (ci-part/check)" >> "$log"; check_tests_file "$log" "check:$m"; return 0 ;;
      fail) ci_fold_end "$RESULTS" check; echo "check failed on $m; see its run" | tee -a "$log" > "$RESULTS/check.why"; check_tests_file "$log" "check:$m"; return 1 ;;
      gone) why="its job ended without an answer, or it refused"; break ;;
      stuck*) why="$(part_stuck_why "$st" "$m")"; lost="waited too long for a lock"; break ;;
    esac
    [ "$deadline" = 0 ] || [ "$now" -lt "$deadline" ] || { why="no answer within ${CI_CHECK_WAIT}s of this run's other jobs${st:+ ($st)}"; break; }
    sleep 1
  done
  # Taken back: today's check, and its result is check's. A red the part posts before check is posted still fails it (report).
  ci_fold_resume "$RESULTS" check "$LOCKS" # heavy work again: the turn first (waits while a gate holds the machine)
  echo "ci-local: taking check back from $m: $why" >> "$log"
  echo "check here: $m $lost" > "$RESULTS/check.where"
  # the subset's results go: today's check runs those files again, and its per-test file is the whole of check's
  [ -z "${CI_TEST_RESULTS_DIR:-}" ] || { rm -rf "${CI_TEST_RESULTS_DIR:?}" && mkdir -p "$CI_TEST_RESULTS_DIR"; }
  lane_wrap check "$log" check_today "$log" # in a release run: only now does check need the lane (it held none while it waited for the part)
}
