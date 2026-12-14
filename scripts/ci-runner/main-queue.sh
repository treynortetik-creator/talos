# ci-runner.sh's main-queue part (sourced by it for `run`, `fallback`, `settled`, `superseded` and `dispatch-wait`; moved out so ci-runner.sh
# stays under 1,000 lines): what a main push run and a dispatch do about the other runs of main's one concurrency group.
# shellcheck shell=bash
# ---------- settle: does this push run wait for a quiet head, and did it stand aside? ----------
# docs/CI-MACHINES.md, "A main run waits for a quiet head (settle)". The waiting itself is ci-local.sh's (scripts/ci-local/settle.sh).
# ci_settle_want: should this main push run wait for a quiet head (scripts/ci-local/settle.sh)? Not a part machine's run (CI_RUN_JOBS),
# not the hostile nightly, not a re-run (attempt 2 or later: "Re-run all jobs" on an older commit asks for that commit to be tested),
# not while main is red (the fix for a red main is tested at once). GitHub unreadable: it waits.
ci_settle_want() {
  local out rc
  { [ -z "${CI_RUN_JOBS:-}" ] && [ "${CI_HOSTILE:-}" != 1 ]; } || return 1
  case "${GITHUB_RUN_ATTEMPT:-1}" in '' | *[!0-9]*) ;; *) [ "${GITHUB_RUN_ATTEMPT:-1}" -le 1 ] || { echo "ci-runner: attempt ${GITHUB_RUN_ATTEMPT:-1} of this run is a re-run: no wait for a quiet head"; return 1; } ;; esac
  out="$(ci_verdict 20 2>/dev/null)" && rc=0 || rc=$?
  [ "$rc" != 1 ] || { echo "ci-runner: main is red ($(printf '%s\n' "$out" | sed -n 's/^last verdict: //p')): no wait for a quiet head"; return 1; }
}
# ci_settled: "superseded=true" when ci-local.sh's settle step stood aside for a newer push (it leaves <CI_SHA_FILE>.superseded), else false
ci_settled() { if [ -s "${CI_SHA_FILE:-/nonexistent}.superseded" ]; then echo superseded=true; else echo superseded=false; fi; }

# ---------- superseded: the commits of main this push's run makes CI skip ----------
# GitHub keeps one run waiting in the main concurrency group and cancels the older waiting one, so a busy hour tests some commits
# of main and not others. A push run marks each commit between its own and the last one with any local-ci status (20 at most)
# report-ci/superseded, success with "not tested: superseded by <sha7>; CI tests main's newest commit": the verdict ignores
# report-ci/*, and a skip never looks like "untested and fine". A commit already marked is left alone. Push runs only.
ci_superseded_mark() {
  local repo="${GITHUB_REPOSITORY:-}" sha="${CI_PLAN_SHA:-${GITHUB_SHA:-}}" c rows marked=0
  [ "${GITHUB_EVENT_NAME:-}" = push ] || { echo "ci-runner: superseded: not a push run; nothing to mark"; return 0; }
  [ -n "$repo" ] && [ -n "$sha" ] || { echo "ci-runner: superseded: needs GITHUB_REPOSITORY and the commit"; return 0; }
  for c in $(git rev-list --first-parent -n 21 "$sha" 2>/dev/null | tail -n +2); do
    rows="$(gh api --paginate "repos/$repo/commits/$c/status?per_page=100" --jq '.statuses[] | [.context, .state] | @tsv' </dev/null 2>/dev/null)" ||
      { echo "ci-runner: superseded: the statuses of ${c:0:7} could not be read; stopped"; break; }
    ! printf '%s\n' "$rows" | grep -q '^local-ci/' || break # tested (or being tested): the walk ends here
    ! printf '%s\n' "$rows" | grep -q '^report-ci/superseded' || continue
    gh api -X POST "repos/$repo/statuses/$c" -f state=success -f context=report-ci/superseded \
      -f description="not tested: superseded by ${sha:0:7}; CI tests main's newest commit" </dev/null >/dev/null 2>&1 &&
      marked=$((marked + 1))
  done
  echo "ci-runner: superseded: $marked commit(s) of main marked as not tested"
  return 0
}

# ---------- dispatch-wait: a dispatch never runs beside a newer push run of main that contains its commit ----------
# docs/CI-MACHINES.md, "Lemnos guards". A dispatch for S waits while a push run of a newer main commit containing S has its Lemnos
# job running (not one with no runner yet: this job holds a runner while it waits); a verdict there closes S as superseded
# (report-ci/superseded, "not tested:"), unless run_anyway. GitHub unreadable, or CI_DISPATCH_MAX_WAIT (7200 s) gone: it runs.
ci_contains() { git -C "$ROOT" merge-base --is-ancestor "$2" "$1" 2>/dev/null; } # ci_contains <newer> <sha>: is sha in newer's history
ci_dispatch_wait() {
  local repo="${GITHUB_REPOSITORY:-}" out="${GITHUB_OUTPUT:-/dev/null}" sha rows id h st waited="" going verdict="" cls deadline poll
  local anyway="$(lower "${INPUT_RUN_ANYWAY:-false}")"
  if [ "${GITHUB_EVENT_NAME:-}" != workflow_dispatch ] || [ "${CI_HOSTILE:-}" = 1 ]; then
    echo "ci-runner: dispatch-wait: not a dispatch (or a hostile one, which is never superseded); nothing to wait for"
    echo "superseded=false" >>"$out"
    return 0
  fi
  sha="${CI_PLAN_SHA:-}"
  [ -n "$sha" ] || sha="$(git -C "$ROOT" rev-parse --verify -q "${INPUT_REF:-}^{commit}" 2>/dev/null ||
    git -C "$ROOT" rev-parse --verify -q "origin/${INPUT_REF:-}^{commit}" 2>/dev/null)"
  if [ -z "$sha" ] || [ -z "$repo" ]; then
    echo "ci-runner: dispatch-wait: no commit or repository to look for; the dispatch runs"
    echo "superseded=false" >>"$out"
    return 0
  fi
  poll="${CI_DISPATCH_POLL:-60}" deadline="${CI_DISPATCH_MAX_WAIT:-7200}"
  printf '%s' "$poll" | grep -Eq '^[0-9]+(\.[0-9]+)?$' || poll=60
  case "$deadline" in '' | *[!0-9]*) deadline=7200 ;; esac
  deadline=$(($(date +%s) + 10#$deadline))
  while :; do
    if ! rows="$(gh api "repos/$repo/actions/workflows/ci-runner.yml/runs?event=push&branch=main&per_page=30" \
      --jq '.workflow_runs[] | select(.status != "completed") | [.id, .head_sha] | @tsv' </dev/null 2>/dev/null)"; then
      echo "ci-runner: dispatch-wait: could not list the push runs of main; the dispatch runs"
      break
    fi
    going=""
    while IFS=$'\t' read -r id h; do
      [ -n "$id" ] && [ -n "$h" ] && [ "$h" != "$sha" ] || continue
      # a commit newer than this checkout is fetched, quietly; one that still cannot be read is not waited on
      git -C "$ROOT" cat-file -e "$h^{commit}" 2>/dev/null || ci_git_net "$ROOT" fetch -q origin main >/dev/null 2>&1 || true
      ci_contains "$h" "$sha" || continue
      st="$(gh api "repos/$repo/actions/runs/$id/jobs?per_page=100" --jq '.jobs[] | select(.name == "local-ci on ci-runner") | .status' </dev/null 2>/dev/null | head -1)"
      if [ "$st" != in_progress ]; then
        echo "ci-runner: dispatch-wait: the push run of ${h:0:7} contains ${sha:0:7}, but its Lemnos job is not running (${st:-unknown}; not started on a runner yet, or done): not waiting on it"
        continue
      fi
      going="$going $h"
      case " $waited " in *" $h "*) ;; *) waited="$waited $h"
        echo "ci-runner: dispatch-wait: waiting behind the push run of ${h:0:7} (it contains ${sha:0:7}): a dispatch never runs beside it" ;; esac
    done <<ROWS
$rows
ROWS
    [ -n "$going" ] || break
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "ci-runner: dispatch-wait: waited the most it may (CI_DISPATCH_MAX_WAIT ${CI_DISPATCH_MAX_WAIT:-7200} s); the dispatch runs"
      echo "superseded=false" >>"$out"
      return 0
    fi
    sleep "$poll"
  done
  for h in $waited; do
    rows="$(gh api --paginate "repos/$repo/commits/$h/status?per_page=100" --jq '.statuses[] | [.context, .state, .description] | @tsv' </dev/null 2>/dev/null)" || continue
    cls="$(printf '%s\n' "$rows" | ci_classify)"
    case "${cls%%$'\t'*}" in green | red) verdict="$h ${cls%%$'\t'*}" ;; esac
  done
  if [ -z "$verdict" ]; then
    [ -z "$waited" ] || echo "ci-runner: dispatch-wait: the run it waited behind gave no verdict; the dispatch runs"
    echo "superseded=false" >>"$out"
    return 0
  fi
  h="${verdict%% *}"
  case "$anyway" in true | 1 | yes | on)
    echo "ci-runner: dispatch-wait: ${h:0:7} has a verdict (${verdict#* }), but this dispatch asked for run_anyway: it runs"
    echo "superseded=false" >>"$out"; return 0 ;;
  esac
  # unmarked, a skip would look like "untested and fine": when the mark cannot be posted, the dispatch runs instead
  if ! gh api -X POST "repos/$repo/statuses/$sha" -f state=success -f context=report-ci/superseded \
    -f description="not tested: superseded by ${h:0:7}, whose push run gave main a verdict; dispatch with run_anyway to test it" </dev/null >/dev/null 2>&1; then
    echo "ci-runner: dispatch-wait: ${h:0:7} gave a verdict, but ${sha:0:7} could not be marked superseded on GitHub; the dispatch runs"
    echo "superseded=false" >>"$out"
    return 0
  fi
  echo "ci-runner: dispatch-wait: ${h:0:7} contains ${sha:0:7} and its run gave main a verdict (${verdict#* }): this dispatch is closed as superseded, not tested"
  echo "superseded=true" >>"$out"
  return 0
}

# (moved here from ci-runner.sh 2026-12-05 to keep that file under the size limit: both are used only by the subcommands below,
# which source this file)
# ---------- fallback ----------
# After Lemnos's own ci-local.sh (green or red): each gating job handed to another machine (CI_FALLBACK, "<machine>:<job,...>"
# per machine, from plan) that has no final answer in this attempt is run here: at once when its machine never picked its job up
# or ended without answering, after CI_REMOTE_DEADLINE (900 s from the run's start) when it is still working. All of them in one
# ci-local.sh call. GitHub never moves a queued job to another runner, so this is the only way a machine that is off still gets
# a verdict (docs/CI-MACHINES.md, "How Lemnos decides"). A job in CI_DECLINE_JOBS (this machine's own setting, a comma list) is
# never taken: when its machine has no answer, an `error` is posted on it instead (after the deadline, or at once when its machine
# is not working on it), so the context never stays pending.
ci_fallback() {
  local spec m list j st final take="" declined="" waiting started deadline now cache local_ci="${CI_LOCAL_SCRIPT:-$HERE/ci-local.sh}" jobs sha
  local notes="" why
  if [ "${GITHUB_EVENT_NAME:-}" = schedule ] && . "$HERE/ci-runner/schedule.sh" && CI_SCHEDULE_NO_YIELD=1 ci_schedule_skip; then return 0; fi # skipped (scripts/ci-runner/schedule.sh); only the yield step waits
  [ -n "${CI_FALLBACK:-}" ] || { echo "ci-runner: fallback: nothing was handed to another machine"; return 0; }
  [ "$(ci_settled)" != superseded=true ] || { echo "ci-runner: fallback: this run stood aside for a newer push (settle); nothing is taken over"; return 0; }
  for spec in $CI_FALLBACK; do
    case "$spec" in
      *[!a-z0-9:,-]* | :* | *: | *, | *,,* | *:*:*) echo "ci-runner: fallback: '$spec' is not <machine>:<job,...>" >&2; return 1 ;;
      *:*) ;; *) echo "ci-runner: fallback: '$spec' is not <machine>:<job,...>" >&2; return 1 ;;
    esac
    for j in $(printf '%s' "${spec#*:}" | tr ',' ' '); do
      case "$j" in check | mod | image | desktop | mobile) ;; *) echo "ci-runner: fallback: '$j' is not a job" >&2; return 1 ;; esac
    done
  done
  case "${CI_DECLINE_JOBS:-}" in
    *[!a-z,]* | ,* | *, | *,,*) echo "ci-runner: fallback: CI_DECLINE_JOBS '$CI_DECLINE_JOBS' is not <job,...>" >&2; return 1 ;;
  esac
  for j in $(printf '%s' "${CI_DECLINE_JOBS:-}" | tr ',' ' '); do
    case "$j" in check | mod | image | desktop | mobile) ;; *) echo "ci-runner: fallback: CI_DECLINE_JOBS '$j' is not a job" >&2; return 1 ;; esac
  done
  ci_guard || return 1
  ci_split_checks fallback || return 1
  [ -n "${CI_ATTEMPT_URL:-}" ] || { echo "ci-runner: fallback needs CI_ATTEMPT_URL" >&2; return 1; }
  sha="$CI_PLAN_SHA"
  started="${CI_RUN_STARTED:-$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-0}" --jq .run_started_at 2>/dev/null)}"
  started="$(date -u -d "$started" +%s 2>/dev/null || date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$started" +%s 2>/dev/null || date +%s)"
  deadline=$((started + 10#${CI_REMOTE_DEADLINE:-900}))
  while :; do
    take="" declined="" waiting=0 now=$(date +%s)
    jobs="$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-0}/jobs?per_page=100" --jq '.jobs[] | [.name, .status] | @tsv' 2>/dev/null)"
    for spec in $CI_FALLBACK; do
      m="${spec%%:*}" list="${spec#*:}"
      st="$(printf '%s\n' "$jobs" | awk -F'\t' -v m="$m" '$1 == m { print $2; exit }')"
      for j in $(printf '%s' "$list" | tr ',' ' '); do
        final="$(ci_attempt_final "$GITHUB_REPOSITORY" "$sha" "$(ci_ns "local-ci/$j")" "$CI_ATTEMPT_URL")" || final=""
        [ -z "$final" ] || continue # answered in this attempt, by anyone
        if [ "$st" = in_progress ] && [ "$now" -lt "$deadline" ]; then waiting=1; continue; fi
        case ",${CI_DECLINE_JOBS:-}," in *",$j,"*) declined="${declined:+$declined }$j:$m"; continue ;; esac # never taken here
        take="${take:+$take,}$j" # queued (never picked up), completed without an answer, unreadable, or past the deadline
      done
    done
    [ "$waiting" = 1 ] || break
    sleep "${CI_FALLBACK_POLL:-30}"
  done
  [ -n "$take" ] || [ -n "$declined" ] || { echo "ci-runner: fallback: every job handed elsewhere is answered in this attempt"; return 0; }
  # A PR that moved on or was closed: the run step and the other machine tested nothing for it, and neither does this.
  if [ "${GITHUB_EVENT_NAME:-}" = pull_request ] && ci_pr_gone; then return 0; fi
  local declfail=0
  for spec in $declined; do
    j="${spec%%:*}" m="${spec#*:}"
    echo "ci-runner: fallback: $j is declined here (CI_DECLINE_JOBS) and $m did not answer; posting error, not running it"
    gh api -X POST "repos/$GITHUB_REPOSITORY/statuses/$sha" -f state=error -f context="$(ci_ns "local-ci/$j")" \
      -f description="not run: this machine declines $j (CI_DECLINE_JOBS) and $m did not answer" \
      -f target_url="${CI_STATUS_URL:-$CI_ATTEMPT_URL}" >/dev/null 2>&1 || {
        # a gating context left unreported is no quiet skip: with nothing to take back this step fails (when a job is taken, the exec
        # below makes this process ci-local.sh, so the ::error:: line is what remains)
        echo "::error::ci-runner: fallback: could not post the error for local-ci/$j; it stays unreported" >&2
        declfail=1
      }
  done
  [ -n "$take" ] || return "$declfail"
  echo "ci-runner: fallback: taking $take here"
  # why each one is answered here, for the end of its status (ci-local.sh): "titan errored" (it closed its pending as an error:
  # stopped or cancelled), "titan did not answer in time" (still working at the deadline), else "titan did not answer"
  for spec in $CI_FALLBACK; do
    m="${spec%%:*}"
    st="$(printf '%s\n' "$jobs" | awk -F'\t' -v m="$m" '$1 == m { print $2; exit }')"
    for j in $(printf '%s' "${spec#*:}" | tr ',' ' '); do
      case ",$take," in *",$j,"*) ;; *) continue ;; esac
      if ci_attempt_errored "$GITHUB_REPOSITORY" "$sha" "$(ci_ns "local-ci/$j")" "$CI_ATTEMPT_URL$m"; then why="$m errored"
      elif [ "$st" = in_progress ]; then why="$m did not answer in time"
      else why="$m did not answer"; fi
      notes="${notes:+$notes;}$j=$why"
    done
  done
  export CI_FALLBACK_NOTES="$notes"
  # what Lemnos's run left out for another machine is not left out again
  unset CI_REMOTE_JOBS CI_PUSH_BEFORE CI_CHECK_PART CI_CHECK_WAIT CI_TITAN_PART
  cache="$(ci_cache_dir)" || return 1
  mkdir -p "$cache/wt" || return 1
  # the nightly and a dispatch are full runs (and the nightly's fuzz is the long one), as Lemnos's own run was
  case "${GITHUB_EVENT_NAME:-}" in
    schedule) export TALOS_FUZZ_MS=60000; ci_exec_local "$cache" "$local_ci" --ref "$sha" --sha "$sha" --full --jobs "$take" ;;
    # a plain dispatch is not --full; a release dispatch (CI_RELEASE=1) is, as ci-runner.sh run has it
    workflow_dispatch) ci_exec_local "$cache" "$local_ci" --ref "$sha" --sha "$sha" $([ "${CI_RELEASE:-}" != 1 ] || echo --full) --jobs "$take" ;;
    # a PR's head is fetched from the PR (ci-local --pr) and pinned to the planned commit, as the run step did
    pull_request) ci_exec_local "$cache" "$local_ci" --pr "$PR_NUMBER" --sha "$sha" --jobs "$take" ;;
    *) ci_exec_local "$cache" "$local_ci" --ref "$sha" --sha "$sha" --jobs "$take" ;;
  esac
}

# ---------- lane-offline ----------
# The nightly's lanes (CI_NIGHTLY_LANES=on, docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)"): the Linux lane runs on Titan's second
# runner (job linux-titan). When plan found no online runner with its label (offline, or paused: the distro is stopped), that job is
# not started (GitHub never moves a queued job), and this step, on Lemnos, posts the lane's two contexts as an error that says
# "not tested: RUNNER: ...": no verdict reads it as green or red, it is never a retry, and the 07:00 nightly-check names it. The
# words that say a lane's runner did not answer. CI_LANE_OFF_WHY is plan's reason (linux_titan_off).
ci_lane_offline() {
  local sha="${CI_PLAN_SHA:-}" repo="${GITHUB_REPOSITORY:-}" why="${CI_LANE_OFF_WHY:-its runner is not online}" cache c ctx
  ci_guard || return 1
  [ "${CI_NIGHTLY:-}" = 1 ] && [ "${CI_HOSTILE:-}" != 1 ] || { echo "ci-runner: lane-offline: only the nightly has lanes; nothing to post"; return 0; }
  [ -n "$sha" ] && [ -n "$repo" ] || { echo "ci-runner: lane-offline needs CI_PLAN_SHA and GITHUB_REPOSITORY" >&2; return 1; }
  if [ "${GITHUB_EVENT_NAME:-}" = schedule ] && . "$HERE/ci-runner/schedule.sh" && CI_SCHEDULE_NO_YIELD=1 ci_schedule_skip; then return 0; fi # the run skipped itself: no lane ran
  cache="$(ci_cache_dir)" || return 1
  mkdir -p "$(ci_logs_dir "$cache")" 2>/dev/null &&
    printf '%s lane=linux-titan not-tested (%s) sha=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$why" "${sha:0:7}" >> "$(ci_logs_dir "$cache")/lanes.log"
  for c in report-ci/check report-ci/linux; do
    ctx="$(ci_ns "$c")"
    echo "ci-runner: lane-offline: $why; posting $ctx as not tested"
    gh api -X POST "repos/$repo/statuses/$sha" -f state=error -f context="$ctx" \
      -f description="$(printf 'not tested: RUNNER: titan-b offline (%s): the Linux lane did not run' "$why" | cut -c1-140)" \
      -f target_url="${CI_STATUS_URL:-${GITHUB_SERVER_URL:-https://github.com}/$repo/actions/runs/${GITHUB_RUN_ID:-0}}" > /dev/null 2>&1 ||
      { echo "::error::ci-runner: lane-offline: could not post the error for $ctx; it stays unreported" >&2; return 1; }
  done
}

# ---------- nightly-verdict ----------
# The nightly's last word (CI_NIGHTLY_LANES=on, docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)"; issue 437): the lane jobs are
# report-only or continue-on-error, so a night whose Linux lane did not run, still ended
# as a green run. This step, in a job that needs every lane job, reads the newest status of this run for each lane context and
# fails when any is not a pass: an error ("not tested: ..." or other), a failure, a pending one nobody finished, or none at all (its
# job never started or was cancelled). It names each lane and why, in the log and the job summary. The 07:00 nightly-check
# (schedule.sh) reads the same contexts; this is the run's own verdict, there for whoever opens the run. It reads only.
ci_nightly_verdict() {
  local sha="${CI_PLAN_SHA:-}" repo="${GITHUB_REPOSITORY:-}" id="${GITHUB_RUN_ID:-}" rows lane ctx res bad="" n=0 line tab=$'\t'
  ci_guard || return 1
  [ "${CI_NIGHTLY:-}" = 1 ] && [ "${CI_HOSTILE:-}" != 1 ] || { echo "ci-runner: nightly-verdict: only the nightly has lanes; nothing to judge"; return 0; }
  [ -n "$sha" ] && [ -n "$repo" ] && [ -n "$id" ] || { echo "ci-runner: nightly-verdict needs CI_PLAN_SHA, GITHUB_REPOSITORY and GITHUB_RUN_ID" >&2; return 1; }
  if [ "${GITHUB_EVENT_NAME:-}" = schedule ] && . "$HERE/ci-runner/schedule.sh" && CI_SCHEDULE_NO_YIELD=1 ci_schedule_skip; then return 0; fi # the run skipped itself: no lane ran
  rows="$(gh api --paginate "repos/$repo/commits/$sha/statuses?per_page=100" --jq '.[] | [.context, .state, (.target_url // ""), (.description // "")] | @tsv' 2>/dev/null)" ||
    { echo "::error::ci-runner: nightly-verdict: the statuses of ${sha:0:7} could not be read; the night's lanes are unjudged, so it is not green" >&2; return 1; }
  for lane in check mobile desktop report-check report-linux; do
    ctx="$(ci_ns "local-ci/$lane")"
    case "$lane" in report-*) ctx="$(ci_ns "report-ci/${lane#report-}")" ;; esac
    # the newest status (GitHub lists newest first) linked to this run, its id matched whole (9 is not 99)
    res="$(printf '%s\n' "$rows" | awk -F'\t' -v c="$ctx" -v r="/actions/runs/$id" '
      $1 == c { i = index($3, r); if (!i) next; ch = substr($3, i + length(r), 1); if (ch != "" && ch != "/" && ch != "#") next
        print $2 "\t" $4; exit }')"
    case "$res" in
      "success$tab"*) line="$ctx: passed" ;;
      "error${tab}not tested:"*) line="$ctx: not tested (${res#*"$tab"})"; bad=1 ;;
      "error$tab"*) line="$ctx: error (${res#*"$tab"})"; bad=1 ;;
      "failure$tab"*) line="$ctx: red (${res#*"$tab"})"; bad=1 ;;
      "pending$tab"*) line="$ctx: still pending after every job ended (${res#*"$tab"}): not tested"; bad=1 ;;
      *) line="$ctx: no status of this run (its job did not start or was cancelled): not tested"; bad=1 ;;
    esac
    n=$((n + 1))
    echo "ci-runner: nightly-verdict: $line"
    [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf -- '- %s\n' "$line" >> "$GITHUB_STEP_SUMMARY" 2>/dev/null || true
  done
  if [ -n "$bad" ]; then
    echo "::error::the nightly is NOT green: a lane was not tested or is red (see the lines above, and the 07:00 check's alert)" >&2
    echo "ci-runner: nightly-verdict: NOT GREEN"
    return 1
  fi
  echo "ci-runner: nightly-verdict: every lane passed ($n of $n)"
}
