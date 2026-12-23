#!/usr/bin/env bash
# The lead's zero-token check: main's verdict and the lead inbox, read with gh alone (no Claude), so a scheduled job runs this
# and wakes an agent only on a hit. Needs a gh login that can read the repository; run it from a checkout of main.
#
#   scripts/lead-check.sh     prints one line and writes it to <home>/state (TALOS_LEAD_CHECK_HOME, else ~/.cache/talos-lead-check)
#
# The line: `<UTC time> main=<green|red|pending> sha=<7> failing=<context,...|-> inbox=<N new, R red|unreadable>`.
# main is the newest of main's last 10 first-parent commits whose five local-ci/* contexts are all final; it is red when one
# of them is failure or error. pending: none of the 10 is final yet. That verdict says nothing of a run that is not over, or of a
# release run beside a newer quick pass, so the line then ends with ` ACT: <sha7> <context> <state> (<description>); ...`: every
# local-ci/* failure or error, whatever its words, on main's tip or on a commit with a run someone dispatched, as a release run is
# (the five come from no other run while pushes run only the quick check). Such a commit is found however many commits are above
# it: from the last 100 dispatched runs of ci-runner.yml, from the ACTs of the last line, and among main's last 30 commits (a
# dispatch of an older sha is listed under the tip of its day). An ACT ends when the same job passes on a newer commit; for a
# dispatched run's check only a pass marked "(release)" does, since no other check runs the release-only installer tests. No
# ACT: an error a cancelled run left on a commit where that job has another result (that one counts), or an error of quick where
# the full check passed. A run that cannot be looked up counts as dispatched: shown, never dropped. The inbox is `lead-inbox.sh
# unread` without --mark, so reading here never moves the reader's mark.
# Exit:
#   0  nothing to do
#   1  a new hit: main is red, the line has an ACT, or the inbox has new red alerts, and that differs from the last run's line
#   3  the same hit as last run (still red, nothing new): the caller decides whether to wake again
#   2  GitHub could not be read
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=ci-runner/gh-account.sh
. "$HERE/ci-runner/gh-account.sh"
REPO="${LEAD_INBOX_REPO:-$(ci_gh_repo "$HERE/.." treynortetik-creator/talos-app)}" # the same as lead-inbox.sh reads
HOME_DIR="${TALOS_LEAD_CHECK_HOME:-$HOME/.cache/talos-lead-check}"
JOBS="check desktop image mobile mod"

fail() { echo "lead-check: cannot read: $*" >&2; exit 2; }

# as the repository owner's account, never gh's active one (scripts/ci-runner/gh-account.sh; CI_GH_USER or GH_TOKEN name another)
errf="$(mktemp "${TMPDIR:-/tmp}/lead-check.XXXXXX")" || fail "no temporary file"
tok="$(ci_gh_token "$REPO" 2>"$errf")" || { why="$(tail -1 "$errf")"; rm -f "$errf"; fail "$why"; }
rm -f "$errf"
export GH_TOKEN="$tok"

# commits <page>: main's first-parent commits, newest first; later pages hang off the first one's tip, so a push cannot shift them
commits() { gh api "repos/$REPO/commits?sha=${tip:-main}&per_page=100&page=$1" --jq '.[].sha' 2>/dev/null </dev/null; }
tip=""
shas="$(commits 1)" || fail "main's commits"
[ -n "$shas" ] || fail "main's commits (none)"
tip="$(printf '%s\n' "$shas" | head -1)"
main=pending sha="$tip" failing=-
last="$(cut -d' ' -f2- "$HOME_DIR/state" 2>/dev/null)"

# runs_of <event>: the head commits of main's last 100 runs of it
runs_of() {
  gh api "repos/$REPO/actions/workflows/ci-runner.yml/runs?event=$1&branch=main&per_page=100" --jq '.workflow_runs[].head_sha' 2>/dev/null
}

# want: the commits (7 characters each) to read below the last 30: those of dispatched runs, and those the last line's ACT named
runs="$(runs_of workflow_dispatch)" || fail "the dispatched runs"
want=" $({ printf '%s\n' "$runs" | cut -c1-7; printf '%s\n' "$last" | grep -oE '[0-9a-f]{7} local-ci/' | cut -c1-7; } | sort -u | tr '\n' ' ')"
# pushed: the push runs' commits. A push posts only quick, so below the last 30 they are read until quick has passed: otherwise a
# batch that lands on top hides the pass that settled an older quick failure
runs="$(runs_of push)" || fail "the push runs"
pushed=" $(printf '%s\n' "$runs" | cut -c1-7 | tr '\n' ' ')"

# by_push <status link>: is it known to be a push's or a schedule's run
by_push() {
  local id
  case "$1" in */actions/runs/[0-9]*) id="${1##*/actions/runs/}" id="${id%%[!0-9]*}" ;; *) return 1 ;; esac
  case "$(gh api "repos/$REPO/actions/runs/$id" --jq .event 2>/dev/null </dev/null)" in push | schedule) return 0 ;; esac
  return 1
}

# dispatched <rows>: did a run other than a push's or a schedule's post one of these statuses
dispatched() {
  local url
  while IFS=$'\t' read -r _ url _; do
    by_push "$url" || return 0
  done <<ROWS
$(printf '%s\n' "$1" | sort -t "$(printf '\t')" -u -k2,2)
ROWS
  return 1
}

# verdict_of <sha> <rows>: sets main, sha and failing when the commit's verdict is final; else 1
verdict_of() {
  local rows="$2" final=1 bad="" j st q
  for j in $JOBS; do
    st="$(printf '%s\n' "$rows" | awk -v j="$j" '$1 == j {print $2; exit}')"
    case "$st" in
      success) ;;
      failure | error) bad="$bad,$j" ;;
      *) final=0 ;;
    esac
  done
  # local-ci/quick (CI_PUSH_MODE=quick): its failure is a red main on its own, whatever the five
  # say (as in ci-runner.sh ci_classify and gate-push.sh red_verdict); its pass, with none of the five posted, is that commit's verdict
  q="$(printf '%s\n' "$rows" | awk '$1 == "quick" {print $2; exit}')"
  case "$q" in
    failure) final=1 bad="$bad,quick" ;; # an error of it (the Mac slept, cancelled, swept) is no verdict: only a failure is red
    success) [ -n "$(printf '%s\n' "$rows" | awk -v s="$JOBS" 'BEGIN{n=split(s,a," ")} {for(i=1;i<=n;i++) if ($1==a[i]) {print 1; exit}}')" ] || final=1 ;;
  esac
  [ "$final" = 1 ] || return 1
  sha="$1"
  if [ -n "$bad" ]; then main=red failing="${bad#,}"; else main=green; fi
}

# settled: the jobs that passed on a newer commit than the one being read ("check-plain": a check pass without "(release)")
n=0 found="" act="" settled=" " page=1
while :; do
  for c in $shas; do
    n=$((n + 1))
    case "$want" in
      *" ${c:0:7} "*) want="${want/ ${c:0:7} / }" ;;
      *) [ "$n" -le 30 ] || case "$settled:$pushed" in *" quick "*:*) continue ;; *:*" ${c:0:7} "*) ;; *) continue ;; esac ;;
    esac
    # every status ever posted, newest first (the combined status shows only a re-run's pending, or a plain pass over a release run's
    # failure). A row: "<job> <state>", the link (never empty: a tab-separated read would join two tabs), the description
    rows="$(gh api --paginate "repos/$REPO/commits/$c/statuses?per_page=100" \
      --jq '.[] | select(.context | startswith("local-ci/")) | "\(.context | ltrimstr("local-ci/")) \(.state)\t\(.target_url // "" | if . == "" then "-" else . end)\t\(.description // "" | gsub("[[:cntrl:]]"; " "))"' \
      2>/dev/null </dev/null)" || fail "statuses of $c"
    [ -n "$found" ] || [ "$n" -gt 10 ] || ! verdict_of "$c" "$rows" || found=1
    # a cancelled run's error answers nothing, nor does any error of quick (verdict_of): read last, so any other result here counts first
    rows="$(printf '%s\n' "$rows" | awk -F '\t' '
      $1 == "quick error" || ($1 ~ / error$/ && index($3, "not tested: run cancelled before this job reported") == 1) { late = late $0 "\n"; next }
      { print } END { printf "%s", late }')"
    # a job's result here is its newest finished one: a re-run still going takes nothing back
    hits="" passed="" read=" "
    while IFS=$'\t' read -r head url desc; do
      read -r job state _ <<<"$head"
      case "$read" in *" $job "*) continue ;; esac
      case "$state" in
        failure | error)
          read="$read$job "
          case "$settled" in *" $job "*) continue ;; esac
          # a release run cancels the push run of its commit: the quick error that leaves is no news beside a passed full check
          case "$job $state:$passed" in "quick error:"*" quick "*) continue ;; esac
          if [ "$job" = check ]; then case "$settled$passed" in *" check-plain "*) ! by_push "$url" || continue ;; esac; fi
          hits="$hits; ${c:0:7} local-ci/$job $state${desc:+ ($desc)}" ;;
        success)
          # quick's pass is its state alone, as in verdict_of; the full check runs all that the quick one does. A skipped check is no pass
          case "$job:$desc" in
            check:"passed on "*" (release)"*) passed="$passed check check-plain quick " ;;
            check:"passed on "*) passed="$passed check-plain quick "; continue ;; # read on: an older failure here may need more
            check:*) ;;
            quick:* | *:"passed on "* | *:"skipped: no affected files" | *:"skipped: no $job inputs changed since "*) passed="$passed $job " ;;
          esac
          read="$read$job " ;;
      esac
    done <<ROWS
$rows
ROWS
    if [ -n "$hits" ] && { [ "$c" = "$tip" ] || dispatched "$rows"; }; then act="$act$hits"; fi
    settled="$settled$passed"
    # every job a full run posts has passed by here: an older failure is history
    all=1
    for j in $JOBS nyx; do case "$settled" in *" $j "*) ;; *) all="" ;; esac; done
    [ -z "$all" ] || { [ -z "$found" ] && [ "$n" -lt 10 ]; } || break 2
  done
  # the end of main's history, or nothing left to look for
  [ $((n % 100)) = 0 ] && [ -n "${want// /}" ] || break
  page=$((page + 1))
  shas="$(commits "$page")" || fail "main's commits (page $page)"
  [ -n "$shas" ] || break
done

# LEAD_CHECK_INBOX: a test's seam, a command line run by eval so a path in it can be quoted; the default is never eval'd
read_inbox() {
  if [ -n "${LEAD_CHECK_INBOX:-}" ]; then eval "$LEAD_CHECK_INBOX"; else bash "$HERE/lead-inbox.sh" unread; fi
}
if out="$(read_inbox 2>/dev/null)"; then
  sum="$(printf '%s\n' "$out" | sed -n 's/^lead-inbox: \([0-9]*\) new (\([0-9]*\) red)$/\1 \2/p' | tail -1)"
  n="${sum% *}" r="${sum#* }"
  [ -n "$sum" ] || n=0 r=0
  inbox="$n new, $r red"
else
  inbox=unreadable r=0
fi

line="main=$main sha=${sha:0:7} failing=$failing inbox=$inbox${act:+ ACT: ${act#; }}"
mkdir -p "$HOME_DIR"
printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$line" | tee "$HOME_DIR/state.part" && mv -f "$HOME_DIR/state.part" "$HOME_DIR/state"

[ "$inbox" = unreadable ] && exit 2
if [ "$main" = red ] || [ -n "$act" ] || [ "${r:-0}" -gt 0 ]; then
  [ "$line" = "$last" ] && exit 3
  exit 1
fi
exit 0
