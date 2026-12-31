# scripts/ci-local/record.sh: the records of a green result, and every rule one is read by. Sourced by jobs-check.sh (so by
# ci-local.sh) and by gate.sh. Definitions only. docs/CI-LOCAL.md, "One full pass" and "Reusing the gate's result".
#
# Two kinds, both "talos-gate-result v1", key=value, "end" last, under <cache>/gate-results:
#   <sha>/bun-all       the gate's whole bridge suite (gate.sh, rec_end); read by reuse_gate_step
#   <sha>/job-<job>     a job of a full pass (CI_FULL_PASS=1, scripts/full-pass.sh); read by a release run and by the gate of a push
# <sha>/red says a job of that commit failed here: nothing about the commit is reused after that.
# The reader and the writer use: CACHE, SHA, RUN_BUN, T_SLOT (only a record older than this is read).
REUSE_MAX_AGE="${CI_REUSE_MAX_AGE:-86400}" # a day at most: CI_REUSE_MAX_AGE can only shorten it
case "$REUSE_MAX_AGE" in *[!0-9]* | ??????*) REUSE_MAX_AGE=86400 ;; esac
REUSE_MAX_AGE=$((10#$REUSE_MAX_AGE < 86400 ? 10#$REUSE_MAX_AGE : 86400))
REUSE_ENV_IGNORED="TALOS_MACHINE TALOS_HELD_LOCKS TALOS_HEAVY_SLOT TALOS_TEST_TMUX_PREFIX TALOS_SHARED_LOCK_HELD TALOS_CI_SLOT_RUN TALOS_CI_NESTED TALOS_LIVE_FENCE_ACTIVE TALOS_LIVE_FENCE_NO_LOCK TALOS_TEST_JUNIT_DIR TALOS_TEST_TIME_FACTOR BUN_INSTALL BUN_INSTALL_CACHE_DIR"
# Job records only, beside the list above: where the records are kept (a gate under test sets it; ci-local drops it
# before any job), who set the time factor (the factor itself is compared as a number), and bun's crash upload switch.
FP_ENV_IGNORED="TALOS_CI_CACHE TALOS_TIME_FACTOR_SOURCE BUN_ENABLE_CRASH_REPORTING"
# Set by each reader: whose record it is (in the words), the knobs compared beside the usual ones, the names left out beside them
REUSE_NOUN="the gate's result" REUSE_WHO="the gate" REUSE_EXTRA="" REUSE_SKIP=""
FP_TOOLS="node pnpm vitest swift xcode python3 tmux os"
reuse_sha() { perl -MDigest::SHA=sha256_hex -e 'local $/; print sha256_hex(scalar(<STDIN>) // "")'; }
reuse_no() { # reuse_no <step> <this run's step> <why>: said in the log, false
  echo "ci-local: not reusing $REUSE_NOUN for $1 ($2): $3"
  return 1
}
# A record's file is read once, into REUSE_TEXT: every rule, and the full pass number, judge that same content
reuse_val() { # reuse_val <key>: the record's value for it, when it has exactly one line for the key
  awk -v k="$1" 'index($0, k "=") == 1 { n++; v = substr($0, length(k) + 2) } END { if (n == 1) print v; else exit 1 }' <<<"$REUSE_TEXT"
}
reuse_env_now() { # NAME=<sha256 of the value> for each knob this process has, in the record's order
  local v
  for v in $(compgen -e | LC_ALL=C sort); do
    case "$v" in
      TALOS_* | BUN_* | NODE_OPTIONS | TZ | CI_HOSTILE | CI_NIGHTLY | CI_RELEASE) ;;
      *) [ -n "$REUSE_EXTRA" ] && [[ "$v" =~ $REUSE_EXTRA ]] || continue ;;
    esac
    case " $REUSE_ENV_IGNORED $REUSE_SKIP " in *" $v "*) continue ;; esac
    printf '%s=%s\n' "$v" "$(printf '%s' "${!v}" | reuse_sha)"
  done
}
reuse_env_rec() { sed -n 's/^env\.//p' <<<"$REUSE_TEXT" | awk -F= -v ig=" $REUSE_ENV_IGNORED $REUSE_SKIP " 'index(ig, " " $1 " ") == 0' | LC_ALL=C sort; }
reuse_time() { perl -e '@t = localtime($ARGV[0]); printf "%02d:%02d", $t[2], $t[1]' "$1"; }
reuse_slots() {
  local s="${TALOS_HEAVY_SLOTS:-$(head -1 "$CACHE/heavy-slots" 2>/dev/null)}"
  printf '%s' "${s//[!0-9]/}"
}
fp_tool() ( # fp_tool <name>: its version here, one line, or none (never with the token: pnpm reads the commit's own settings)
  unset GH_TOKEN GITHUB_TOKEN
  case "$1" in
    node) node --version ;;
    pnpm) pnpm --version ;;
    vitest) sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' node_modules/vitest/package.json ;;
    swift) swift --version ;;
    xcode) xcodebuild -version | tr '\n' ' ' ;;
    python3) python3 --version ;;
    tmux) tmux -V ;;
    os) { sw_vers -productVersion && sw_vers -buildVersion || uname -sr; } | tr '\n' ' ' ;;
  esac 2>/dev/null < /dev/null | head -1 | tr -d '\r' | grep . || echo none
)
# fp_scripts <checkout> [<path>...]: one hash over the scripts that run the jobs (default: all of scripts/, without the test files)
fp_scripts() {
  local root="$1"
  shift
  [ $# -gt 0 ] || set -- scripts
  git -C "$root" ls-files -z --cached --others --exclude-standard -- "$@" 2>/dev/null | (cd "$root" && LC_ALL=C sort -zu |
    perl -MDigest::SHA -0ne 'chomp; next if /\.test\.tsx?$/ || !-f $_; print "$_ ", Digest::SHA->new(256)->addfile($_)->hexdigest, "\n"') | reuse_sha
}
# reuse_check <step> <cmd> <this run's step>: every rule a record ($REUSE_REC) is read by; false with its reason. REUSE_TOOLS=1 (a
# job record) compares every tool, not bun alone, and the scripts it ran with ($REUSE_INPUTS). Sets REUSE_AT.
reuse_check() {
  local id="$1" cmd="$2" what="$3" dir f="$REUSE_REC" now tree tf gtf d k keys
  dir="${f%/*}"
  [ -e "$f" ] || [ -L "$f" ] || { reuse_no "$id" "$what" "$REUSE_WHO left none for this commit"; return 1; }
  # the writer's own file: not a link, this user's, nobody else may write it, its folder or the folder of folders
  # (the record and its folder also: made before this run began, by their ctime)
  perl -e 'sub ok { my ($p, $t, $before) = @_; my @s = lstat($p) or return 0; return 0 if -l _; return 0 if $t eq "d" ? !-d _ : !-f _; return 0 if $s[4] != $<; return 0 if $s[2] & 022; return 0 if defined $before && $s[10] > $before; 1 }
    exit(ok($ARGV[0], "f", $ARGV[3]) && ok($ARGV[1], "d", $ARGV[3]) && ok($ARGV[2], "d") ? 0 : 1)' "$f" "$dir" "$CACHE/gate-results" "${T_SLOT:-$(date +%s)}" ||
    { reuse_no "$id" "$what" "the record is not $REUSE_WHO's own file (a link, or another user's, or others can write it or its folders, or it was written after this run began)"; return 1; }
  [ -n "${REUSE_TEXT:-}" ] || REUSE_TEXT="$(cat "$f" 2>/dev/null)"
  [ "$(head -1 <<<"$REUSE_TEXT")" = "talos-gate-result v1" ] && [ "$(tail -1 <<<"$REUSE_TEXT")" = end ] ||
    { reuse_no "$id" "$what" "the record is partial or not $REUSE_WHO's format"; return 1; }
  keys="step cmd sha tree gate at machine uid ci time_factor heavy_slots bun"
  [ "${REUSE_TOOLS:-0}" = 0 ] || for k in $FP_TOOLS; do keys="$keys tool.$k"; done
  [ "${REUSE_TOOLS:-0}" = 0 ] || keys="$keys inputs"
  for k in $keys; do
    reuse_val "$k" > /dev/null || { reuse_no "$id" "$what" "the record lacks $k, or has it twice"; return 1; }
  done
  [ "$(reuse_val step)" = "$id" ] || { reuse_no "$id" "$what" "the record is for another step"; return 1; }
  [ "$(reuse_val cmd)" = "$cmd" ] || { reuse_no "$id" "$what" "$REUSE_WHO ran another command ($(reuse_val cmd))"; return 1; }
  [ "$(git rev-parse HEAD 2>/dev/null)" = "$SHA" ] || { reuse_no "$id" "$what" "this checkout is not the commit"; return 1; }
  [ "$(reuse_val sha)" = "$SHA" ] || { reuse_no "$id" "$what" "the record is for another commit"; return 1; }
  tree="$(git rev-parse "$SHA^{tree}" 2>/dev/null)"
  [ -n "$tree" ] && [ "$(reuse_val tree)" = "$tree" ] || { reuse_no "$id" "$what" "the record is for another tree"; return 1; }
  [ "${REUSE_TOOLS:-0}" = 0 ] || [ "$(reuse_val inputs)" = "$REUSE_INPUTS" ] ||
    { reuse_no "$id" "$what" "other inputs (the scripts it was run with differ)"; return 1; }
  REUSE_AT="$(reuse_val at)"
  case "$REUSE_AT" in '' | *[!0-9]* | ???????????????*) reuse_no "$id" "$what" "the record has no usable time"; return 1 ;; esac
  now="$(date +%s)"
  [ $((now - 10#$REUSE_AT)) -ge -60 ] && [ $((now - 10#$REUSE_AT)) -le "$REUSE_MAX_AGE" ] ||
    { reuse_no "$id" "$what" "the record is older than $REUSE_MAX_AGE s, or from the future (at $REUSE_AT, now $now)"; return 1; }
  [ "$(reuse_val machine)" = "$(hostname -s 2>/dev/null)" ] || { reuse_no "$id" "$what" "the record is from another machine"; return 1; }
  [ "$(reuse_val uid)" = "$(id -u)" ] || { reuse_no "$id" "$what" "the record is another user's"; return 1; }
  [ "$(reuse_val ci)" = "${REUSE_CI-${CI:-}}" ] || { reuse_no "$id" "$what" "another CI variable (here '${REUSE_CI-${CI:-}}', $REUSE_WHO's '$(reuse_val ci)')"; return 1; }
  tf="$(awk -v n="${TALOS_TEST_TIME_FACTOR:-}" 'BEGIN { print (n ~ /^[0-9]+(\.[0-9]+)?$/ && n + 0 >= 1) ? n + 0 : 1 }')"
  # A higher factor gives every test a longer budget, so a pass at a higher factor proves less. The record's factor may be lower than
  # this run's or equal (its tests had budgets as tight as these or tighter: this run would pass too), never higher. The factor
  # follows the machine's load (scripts/talos-machine.sh), so the two differ often and equal-only would almost never reuse.
  # Known limit: a test that waits t(ms) and asserts nothing happened has a longer window at a higher factor. Those windows scale with
  # the machine's speed (a loaded machine is slower), so a shorter window at a lower factor is the same strength for its machine and is taken as equal.
  gtf="$(reuse_val time_factor)"
  case "$gtf" in '' | *[!0-9.]* | *.*.* | .* | *.) reuse_no "$id" "$what" "the record's time factor is not a number ('$gtf')"; return 1 ;; esac
  awk -v g="$gtf" -v h="$tf" 'BEGIN { exit (g + 0 >= 1 && g + 0 <= h + 0) ? 0 : 1 }' ||
    { reuse_no "$id" "$what" "another time factor ($REUSE_WHO's $gtf, this run's $tf: $REUSE_WHO's must be 1 or more and no higher than this run's, or its tests had longer budgets)"; return 1; }
  [ "$(reuse_val heavy_slots)" = "$(reuse_slots)" ] || { reuse_no "$id" "$what" "another number of heavy slots"; return 1; }
  [ "$(reuse_val bun)" = "${RUN_BUN:-none}" ] || { reuse_no "$id" "$what" "another bun (here ${RUN_BUN:-none}, $REUSE_WHO's $(reuse_val bun))"; return 1; }
  if [ "${REUSE_TOOLS:-0}" != 0 ]; then
    for k in $FP_TOOLS; do
      d="$(fp_tool "$k")"
      [ "$(reuse_val "tool.$k")" = "$d" ] || { reuse_no "$id" "$what" "another $k (here $d, $REUSE_WHO's $(reuse_val "tool.$k"))"; return 1; }
    done
  fi
  if [ "$(reuse_env_now)" != "$(reuse_env_rec)" ]; then
    d="$(diff <(reuse_env_now) <(reuse_env_rec) | sed -n 's/^[<>] \([^=]*\)=.*/\1/p' | LC_ALL=C sort -u | tr '\n' ' ')"
    reuse_no "$id" "$what" "another environment (a knob that changes what a test does differs: ${d% })"
    return 1
  fi
}

# ---------- the full pass's records ----------
fp_knobs() { # fp_knobs <job>: the knobs of these records; the ones only that job reads are compared for it alone
  REUSE_SKIP="$FP_ENV_IGNORED"
  case "$1" in nyx) REUSE_EXTRA='^NYX_' ;; check) REUSE_EXTRA='^CHRONOS_' ;; *) REUSE_EXTRA="" ;; esac
}
fp_cmd() { echo "job_$1 release full latest=${LATEST:-0}"; }
# fp_read <record> <job> <inputs> <this run's step> [<its content, already read>]: reuse_check with these records' settings.
# Leaves the content in REUSE_TEXT for the caller's reuse_val and fp_log_ok
fp_read() {
  REUSE_TEXT="${5:-}"
  local REUSE_REC="$1" REUSE_INPUTS="$3" REUSE_TOOLS=1 REUSE_EXTRA REUSE_SKIP
  local REUSE_NOUN="the full pass's result" REUSE_WHO="the full pass"
  fp_knobs "$2"
  reuse_check "job-$2" "$(fp_cmd "$2")" "$4"
}
fp_red() { [ -e "$CACHE/gate-results/$SHA/red" ]; }
fp_mark_red() { # makes the folder if need be, a real one of this user's, closed to others; a link there, or as the mark, goes first
  local d="$CACHE/gate-results/$SHA"
  [ "${#SHA}" = 40 ] || return 0
  (
    umask 077
    [ ! -L "$d" ] || rm -f "$d"
    mkdir -p "$d" && [ ! -L "$d" ] && [ -O "$d" ] && chmod 700 "$d" || exit 1
    [ ! -L "$d/red" ] || rm -f "$d/red"
    : > "$d/red"
  )
}
fp_drop() { # fp_drop <job>: every record of that job for this tree goes, whichever commit wrote it: a pass never outlives a later red
  local tree f
  tree="$(git rev-parse -q --verify "$SHA^{tree}" 2>/dev/null)" || return 0
  for f in "$CACHE"/gate-results/*/"job-$1"; do
    if [ -f "$f" ] && grep -qx "tree=$tree" "$f"; then rm -f "$f" "$f.log"; fi
  done
  return 0
}
# fp_write <record> <job> <cmd> <inputs> <seconds> <log> <warned 0|1>: a record of a pass that just ran, whole or not at all.
# Sets FP_SUM, the hash of exactly what was written (held here, in memory: nothing a job does to the file later changes it)
fp_write() {
  local f="$1" dir="${1%/*}" body REUSE_EXTRA REUSE_SKIP
  fp_knobs "$2"
  [ -f "$6" ] || return 1 # no log, no record: the record names it as its proof
  (
    umask 077
    mkdir -p "$dir" || exit 1
    [ ! -L "$CACHE/gate-results" ] && [ ! -L "$dir" ] || exit 1
    # the record's own copy of the log: a later run of the commit starts the job's log anew
    rm -f "$f.log" && cp "$6" "$f.log"
  ) || return 1
  body="$(
      echo "talos-gate-result v1"
      echo "step=job-$2"
      echo "cmd=$3"
      echo "sha=$SHA"
      echo "tree=$(git rev-parse -q --verify "$SHA^{tree}")"
      echo "inputs=$4"
      echo "gate=${CI_NONCE:-$$}"
      echo "at=$(date +%s)"
      echo "seconds=$5"
      echo "machine=$(hostname -s 2>/dev/null)"
      echo "uid=$(id -u)"
      echo "ci=${CI:-}"
      echo "time_factor=$(awk -v n="${TALOS_TEST_TIME_FACTOR:-}" 'BEGIN { print (n ~ /^[0-9]+(\.[0-9]+)?$/ && n + 0 >= 1) ? n + 0 : 1 }')"
      echo "heavy_slots=$(reuse_slots)"
      echo "bun=${RUN_BUN:-none}"
      for k in $FP_TOOLS; do echo "tool.$k=$(fp_tool "$k")"; done
      reuse_env_now | sed 's/^/env./'
      echo "result=pass"
      echo "warned=$7"
      echo "log=$f.log"
      echo "log_sha=$(reuse_sha < "$f.log")"
      echo "end"
  )"
  FP_SUM="$(printf '%s\n' "$body" | reuse_sha)"
  (umask 077 && tmp="$(mktemp "$f.XXXXXX")" && printf '%s\n' "$body" > "$tmp" && mv -f "$tmp" "$f")
}

# ---------- the full pass number ----------
# A release run and the gate of a push take records only when handed the number their full pass printed, from outside the commit
# (ci-runner.yml, full_pass; CI_PASS_NUMBER for gate.sh --push): one hash over the records, so a record written or changed by
# anything else is not one of them.
fp_digest() { printf '%s\n' $1 | LC_ALL=C sort | reuse_sha; } # fp_digest "job-<job>:<record hash> ..."
fp_number() { [ -z "${FP_SUMS:-}" ] || echo "ci-local: full pass number: $(fp_digest "$FP_SUMS") (give it to the push as CI_PASS_NUMBER and to the release dispatch as full_pass)"; }
# fp_number_check: sets FP_WHY, why this run's number lets no record be used, or nothing; keeps what it hashed in FP_TEXT_<job>.
# The number is untrusted text: never printed. Run it in the shell that reads the records, not in $(...)
fp_number_check() {
  local n="${CI_PASS_NUMBER:-}" f j text sums=""
  unset "${!FP_TEXT_@}" FP_WHY
  FP_WHY="no full pass number was given to this run"
  [ -n "$n" ] || return 0
  FP_WHY="the full pass number given is not 64 hex characters"
  [[ "$n" =~ ^[0-9a-f]{64}$ ]] || return 0
  for f in "$CACHE/gate-results/$SHA"/job-*; do
    j="${f##*/job-}"
    case "$j" in *[!a-z]*) continue ;; esac
    [ -f "$f" ] || continue
    text="$(cat "$f")"
    sums="$sums job-$j:$(printf '%s\n' "$text" | reuse_sha)"
    printf -v "FP_TEXT_$j" '%s' "$text"
  done
  FP_WHY=""
  [ "$(fp_digest "$sums")" = "$n" ] || FP_WHY="the records of this commit here are not the ones the full pass number was made over"
}

# ---------- what ci-local.sh does with them ----------
fp_off_why() { # why this run reuses nothing, or nothing
  if [ "${CI_REUSE:-1}" != 1 ]; then echo "CI_REUSE is not 1 (it is '${CI_REUSE}'): reuse is off"
  elif [ -e "$CACHE/reuse-off" ]; then echo "the reuse-off file is there"
  elif [ "${CI_HOSTILE:-}" = 1 ]; then echo "a hostile run never reuses"
  elif [ -n "${CI_NIGHTLY:-}" ]; then echo "the nightly never reuses"
  elif [ "${CI_STATUS_PREFIX:-local-ci}" != local-ci ]; then echo "this is not a local-ci run (${CI_STATUS_PREFIX})"
  elif fp_red; then echo "a job of this commit failed here before, and a rerun tests everything again"
  fi
}
fp_log_ok() { # after fp_read: the log that record names is what the pass wrote
  local log sum
  [ "$(reuse_val result)" = pass ] && [[ "$(reuse_val warned)" =~ ^[01]$ ]] &&
    log="$(reuse_val log)" && [ -f "$log" ] && [ -s "$log" ] && [ ! -L "$log" ] &&
    sum="$(reuse_sha < "$log")" && [ -n "$sum" ] && [ "$(reuse_val log_sha)" = "$sum" ]
}
# fp_start: the full pass runs the code of this checkout, so it must be exactly the commit it records (the scripts are hashed when
# loaded and again at each record)
fp_start() {
  [ "$(git -C "$ROOT" rev-parse HEAD 2>/dev/null)" = "$SHA" ] && [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=all 2>&1)" ] &&
    [ -z "$(git -C "$ROOT" ls-files -v | grep -m1 '^[a-zS]')" ] && return 0
  echo "ci-local: a full pass starts from a clean checkout at exactly ${SHA:0:7}: this one is not" >&2
  return 1
}
# Only the planning shell grants reuse. A file left by a build or another job cannot add a job to the list.
FP_REUSED=""
fp_reused() { [ -z "${SETUP_FAILED:-}" ] && [[ " $FP_REUSED " == *" $1 "* ]] && [ -s "$RESULTS/$1.fullpass" ]; }
# fp_plan: once, in the main shell of a release run, before any job starts: what is not run is decided here and written into this
# run's results (<job>.fullpass: "<time>\t<log>\t<warned>"; <job>.fpwhy for the job's log). The full pass itself reads nothing.
fp_plan() {
  local j why rec inputs text REUSE_TEXT REUSE_AT
  [ "${CI_RELEASE:-}" = 1 ] && [ "${CI_FULL_PASS:-}" != 1 ] || return 0
  why="$(fp_off_why)"
  [ -n "$why" ] || { fp_number_check; why="$FP_WHY"; }
  [ -n "$why" ] || [ "${GITHUB_REF:-}" = refs/heads/main ] || why="a full pass number counts only for a run on main"
  [ -z "$why" ] || { echo "ci-local: nothing reused from an earlier pass: $why"; return 0; }
  inputs="$(fp_scripts "$ROOT")"
  for j in "${WANT[@]}"; do
    case "$j" in check | mod | image | desktop | mobile | nyx) ;; *) continue ;; esac
    rec="$CACHE/gate-results/$SHA/job-$j"
    text="FP_TEXT_$j" # what the number was checked over; "none": no record then, so one that appears now is not read
    if [ "$j" = check ] && [ -f "$RESULTS/parts-wanted" ]; then
      echo "ci-local: not reusing the full pass's result for job-check: parts of check run on other machines" >> "$RESULTS/$j.fpwhy"
    elif fp_read "$rec" "$j" "$inputs" "job_$j" "${!text:-none}" >> "$RESULTS/$j.fpwhy"; then
      if fp_log_ok; then
        printf '%s\t%s\t%s\n' "$(reuse_time "$REUSE_AT")" "$(reuse_val log)" "$(reuse_val warned)" > "$RESULTS/$j.fullpass" || continue
        FP_REUSED="$FP_REUSED $j"
        # On a release fast has only typecheck and lint, both in check. It has no record of its own.
        if [ "$j" = check ] && [ -z "$FAST_BASE" ] && wants fast; then
          cp "$RESULTS/check.fullpass" "$RESULTS/fast.fullpass" && FP_REUSED="$FP_REUSED fast"
        fi
      else echo "ci-local: not reusing the full pass's result for job-$j (job_$j): the log it names is gone or changed" >> "$RESULTS/$j.fpwhy"; fi
    fi
  done
}
# fp_skipped <job> <log>: the job does not run, and its log says where the pass's own is
fp_skipped() {
  local j="$1" log="$2" at from
  IFS=$'\t' read -r at from _ < "$RESULTS/$j.fullpass"
  keep_prev_log "$log"
  : > "$log"; : > "${log%.log}.notrun"
  echo "ci-local: $j not run now: green, from the full pass at $at (the same commit ${SHA:0:7}, machine, tools and settings; its log: $from)" >> "$log"
}
fp_words() { # fp_words <job>: the words of the status of a job that did not run. "passed on" is what every reader of a status takes
  local at from warned # as a pass; "not run now" says it is an earlier run's (scripts/release-carry.sh never carries one on)
  IFS=$'\t' read -r at from warned < "$RESULTS/$1.fullpass"
  printf 'passed on %s%s, not run now: from the full pass at %s (%s)' "$WHERE" "$([ "$1" = check ] && echo " (release)")" "$at" "${from##*/}"
  [ "$warned" != 1 ] || printf ', with warnings (see its log)'
}
# fp_record <job> <seconds> <log>: after a job of a full pass that ran and is truly green
fp_record() {
  local j="$1" secs="$2" log="$3" warned=0
  [ "${CI_FULL_PASS:-}" = 1 ] && [ "${CI_STATUS_PREFIX:-local-ci}" = local-ci ] && [ "${#SHA}" = 40 ] || return 0
  case "$j" in check | mod | image | desktop | mobile | nyx) ;; *) return 0 ;; esac
  [ ! -s "$RESULTS/$j.flaky" ] && [ ! -s "${log%.log}.notrun" ] && ! ci_slept_since "$T_SLOT" || return 0
  [ "$(git rev-parse HEAD 2>/dev/null)" = "$SHA" ] && ! fp_red || return 0
  [ "$j" != check ] || [ ! -f "$RESULTS/parts-wanted" ] || return 0
  [ ! -s "$RESULTS/$j.warn" ] || warned=1
  [ "$(fp_scripts "$ROOT")" = "$FP_SCRIPTS0" ] || { echo "ci-local: not recorded: job-$j: scripts/ changed while the pass ran"; return 0; }
  if fp_write "$CACHE/gate-results/$SHA/job-$j" "$j" "$(fp_cmd "$j")" "$FP_SCRIPTS0" "$secs" "$log" "$warned"; then
    FP_SUMS="${FP_SUMS:-} job-$j:$FP_SUM"
    echo "ci-local: recorded for the release run and the push gate: job-$j at ${SHA:0:7}"
  else echo "ci-local: not recorded: job-$j at ${SHA:0:7} could not be written"; fi
}
