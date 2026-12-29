#!/usr/bin/env bash
# Sourced by release-cut.sh, publish-public.sh and apps/desktop/scripts/release-publish.sh, each of which demands green CI jobs on the
# release sha. RELEASE_CUT_CARRY names a file with the jobs that may count from an older sha instead, one per line:
#   local-ci/<job> <older full sha> <why the difference cannot reach this job>
# (blank lines and # lines are ignored). People decide each line; this only checks that what it claims is true. Unset: nothing is carried.
# A pass may be a day old when the release run is dispatched: RELEASE_CARRY_AT, which release-cut.sh exports, so that a resume hours
# later cannot strand a release whose tag is already out. Unset (a script run by hand): now.
carry_jobs() { # carry_jobs <checkout> <release sha> <owner/repo> <required job>...: "<job> <older sha> <run> <why>" per line, 1 when a line does not hold
  local dir="$1" sha="$2" repo="$3" file="${RELEASE_CUT_CARRY:-}" ctx old why job row state desc at who url run own seen=" "
  shift 3
  [ -n "$file" ] || return 0
  carry_no() { echo "carried jobs, ${ctx:-$file}: $1" >&2; return 1; }
  [ -f "$file" ] && [ -r "$file" ] || { carry_no "the file cannot be read"; return 1; }
  while read -r ctx old why || [ -n "$ctx" ]; do
    case "$ctx" in '' | '#'*) continue ;; esac
    job="${ctx#local-ci/}"
    [[ "$ctx" =~ ^local-ci/[a-z]+$ ]] && case " $* " in *" $job "*) true ;; *) false ;; esac || { carry_no "not a required job"; return 1; }
    case "$seen" in *" $job "*) carry_no "named twice"; return 1 ;; esac
    seen="$seen$job "
    [ -n "$why" ] || { carry_no "no reason given"; return 1; }
    [[ "$old" =~ ^[0-9a-f]{40}$ ]] && [ "$old" != "$sha" ] && git -C "$dir" merge-base --is-ancestor "$old" "$sha" 2>/dev/null ||
      { carry_no "'$old' is not the full sha of an older commit of ${sha:0:7}"; return 1; }
    row="$(carry_status "$repo" "$old" "$ctx")" || { carry_no "the statuses of ${old:0:7} cannot be read"; return 1; }
    IFS=$'\t' read -r state desc at who url <<<"${row%%$'\n'*}" # the newest
    [ "$state" = success ] && [ "$who" = "github-actions[bot]" ] && case "$desc" in *[Ss]kipped* | *"not run now"*) false ;; "passed on ci-runner"*) true ;; *) false ;; esac ||
      { carry_no "on ${old:0:7} it is ${state:-missing} (\"$desc\"), not a pass of our runner"; return 1; }
    [ "$job" != check ] || case "$desc" in *" (release)"*) ;; *) carry_no "on ${old:0:7} it is not a release run's"; return 1 ;; esac
    node -e 'const s = ((process.argv[2] ? Date.parse(process.argv[2]) : Date.now()) - Date.parse(process.argv[1])) / 1000; process.exit(s >= -60 && s <= 86400 ? 0 : 1)' "$at" "${RELEASE_CARRY_AT:-}" || { carry_no "it passed on ${old:0:7} at $at, more than a day before the dispatch"; return 1; }
    run="${url#"https://github.com/$repo/actions/runs/"}" run="${run%%/*}"
    [[ "$run" =~ ^[0-9]+$ ]] && [ "$(gh api "repos/$repo/actions/runs/$run" --jq '[.event, .head_branch, .display_title, .path] | join("|")' </dev/null 2>/dev/null)" = "workflow_dispatch|main|CI runner release|.github/workflows/ci-runner.yml" ] ||
      { carry_no "its pass on ${old:0:7} does not come from a release run"; return 1; }
    # a red on the release sha itself, whatever came after it, is never papered over by an older green; nor is a run still going
    own="$(carry_status "$repo" "$sha" "$ctx")" || { carry_no "the statuses of ${sha:0:7} cannot be read"; return 1; }
    ! grep -q '^failure' <<<"$own" && case "$own" in '' | success$'\t'* | error$'\t'"not tested: run cancelled before this job reported"*) true ;; *) false ;; esac ||
      { carry_no "on ${sha:0:7} itself it is red or not finished"; return 1; }
    if grep -q '^failure' <<<"$row"; then why="$why (it was red there before it passed)"; fi
    echo "$job $old $run $why"
  done <"$file"
  # one job besides nyx, which the publish scripts do not look at, has to have run on the release sha
  for job in "$@"; do case "$seen nyx " in *" $job "*) ;; *) return 0 ;; esac; done
  ctx="" && carry_no "every job is carried over: one besides nyx has to run on ${sha:0:7}"
}
carry_status() { # carry_status <repo> <sha> <context>: its statuses, newest first: state, description, time, who posted it, link
  local rows
  rows="$(gh api --paginate "repos/$1/commits/$2/statuses?per_page=100" --jq '.[] | [.context, .state, .description, .created_at, .creator.login, .target_url] | @tsv' </dev/null 2>/dev/null)" || return 1
  awk -F'\t' -v c="$3" '$1 == c { sub(/^[^\t]*\t/, ""); print }' <<<"$rows"
}
