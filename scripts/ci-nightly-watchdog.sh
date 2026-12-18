#!/bin/bash
# The machine-side watchdog of the nightly lanes: when the night has no run of its kind, it dispatches one and tells the lead.
# docs/CI-MACHINES.md, "The nightly by hand, and on time".
#
#   scripts/ci-nightly-watchdog.sh nightly|hostile
#
# Run by launchd on the lead's Mac (scripts/ci-nightly-install.sh) at 02:45 for the nightly and 05:10 for the hostile nightly, each a
# little after the dispatch it backs up (02:17, 04:43), so a dispatch that never started, failed, or whose Mac slept through it is
# caught the same night. GitHub's own cron is no part of it: it dropped the 02:17 schedule on 2026-12-07.
# A run EXISTS for the night when either holds:
#   - logs/ci-nightly.log has this night's "<kind>: exit 0: https://..." line, or nightly-dispatch/<kind>-<local date> exists (the run got
#     past its skips);
#   - ci-runner.yml has a run of event schedule or workflow_dispatch (queued, in progress or done) created since 22:00 of the evening before
#     whose title is exactly "CI runner nightly=<kind>" (the workflow's run-name: the two schedules and a dispatch with that input; any
#     other dispatch, a push or a redispatch has another title and counts for nothing).
# No run: it runs scripts/ci-nightly.sh <kind> (the owner's account by name, a time limit, retries) and writes ONE alert for the lead in
# <cache>/alerts (TALOS_CI_CACHE, default ~/.cache/talos-ci; ci-alerts.sh watch passes it on). GitHub unreadable, no account, a missing
# sibling script, a failed dispatch: also one alert each (once per kind and night), never a silent exit.
# It takes the per-kind, per-night lock it shares with ci-nightly.sh (scripts/ci-runner/nightly-lock.sh), so a Mac waking with both agents due
# dispatches once; it does nothing while another holder has it.
# Clock for tests: CI_NIGHTLY_WATCHDOG_NOW (epoch). Exit: 0 a run exists or was dispatched, 64 usage, 1 anything else.
set -u
kind="${1:-}"
case "$kind" in nightly | hostile) ;; *) echo "usage: ci-nightly-watchdog.sh nightly|hostile" >&2; exit 64 ;; esac
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
HERE="$(cd "$(dirname "$0")" && pwd)"
cache="${TALOS_CI_CACHE:-${HOME:-/nonexistent}/.cache/talos-ci}"
now="${CI_NIGHTLY_WATCHDOG_NOW:-$(date +%s)}"
night="$(date -d "@$now" +%F 2>/dev/null || date -r "$now" +%F)"
log="$cache/logs/ci-nightly.log"
mkdir -p "$cache/logs" "$cache/alerts" "$cache/nightly-watchdog" 2>/dev/null

# said <type> <message>: one line in the log; one alert file for the lead per kind, night and type
said() { printf '%s %s: exit %s: watchdog: %s\n' "$(date '+%F %H:%M:%S')" "$kind" "$1" "$2" >> "$log" 2>/dev/null; }
alert() {
  local type="$1" msg="$2" mark="$cache/nightly-watchdog/$kind-$night-$1"
  echo "ci-nightly-watchdog: $msg" >&2
  [ ! -e "$mark" ] || return 0
  { printf '%s\n' "$msg" > "$cache/alerts/.$now-$$-$kind-watchdog-$type.part" &&
      mv -f "$cache/alerts/.$now-$$-$kind-watchdog-$type.part" "$cache/alerts/$now-$$-$kind-watchdog-$type.txt" &&
      : > "$mark"; } 2>/dev/null || echo "ci-nightly-watchdog: the alert could not be written to $cache/alerts" >&2
}
die() { # <type> <why>
  said 1 "$2"
  alert "$1" "the $kind watchdog could not check or dispatch the $kind run of $night (scripts/ci-nightly-watchdog.sh): $2"
  exit 1
}
limited() { # the command in its own process group, the whole group stopped at the limit (as scripts/ci-nightly.sh)
  # shellcheck disable=SC2016
  perl -e '$t=shift; $p=fork; if(!$p){setpgrp(0,0); exec @ARGV} $SIG{ALRM}=sub{kill "TERM",-$p; sleep 5; kill "KILL",-$p; exit 142}; alarm $t; waitpid($p,0); exit($? & 127 ? 128+($? & 127) : $? >> 8)' "$@"
}

[ -f "$HERE/ci-runner/gh-account.sh" ] && [ -f "$HERE/ci-runner/nightly-lock.sh" ] && [ -f "$HERE/ci-nightly.sh" ] ||
  die missing "scripts missing next to the watchdog in $HERE (ci-nightly.sh, ci-runner/gh-account.sh, ci-runner/nightly-lock.sh): reinstall with scripts/ci-nightly-install.sh"
# shellcheck source=ci-runner/gh-account.sh
. "$HERE/ci-runner/gh-account.sh"
# shellcheck source=ci-runner/nightly-lock.sh
. "$HERE/ci-runner/nightly-lock.sh"
if ! ci_nl_take "$cache" "$kind" "$night"; then
  echo "ci-nightly-watchdog: another dispatch of the $kind run is going (lock held); nothing to do"
  exit 0
fi
trap 'ci_nl_release "$cache" "$kind" "$night"' EXIT

# a run of this kind already went out from this machine, or got past its skips
if grep -qE "^$night [0-9:]+ $kind: exit 0: https" "$log" 2>/dev/null || [ -e "$cache/nightly-dispatch/$kind-$night" ]; then
  echo "ci-nightly-watchdog: the $kind run of $night is on record (log or marker); nothing to do"
  exit 0
fi

# the dispatch stood aside for a release run (scripts/ci-nightly.sh): no run is wanted tonight, so none is "missing"
if [ -e "$cache/nightly-standaside/$kind-$night" ]; then
  echo "ci-nightly-watchdog: the $kind dispatch of $night stood aside for a release run; nothing to do"
  exit 0
fi

repo="${CI_REPO:-$(ci_gh_origin_repo "$HERE/..")}"
[ -n "$repo" ] || die norepo "no repository: set CI_REPO=<owner>/<name>"
err="$cache/.ci-nightly-watchdog-gh.err"
tok="$(ci_gh_token "$repo" 2>"$err")" || die gh "$(tail -1 "$err" 2>/dev/null)"
since="$(perl -MPOSIX -e '@t = localtime shift; $h = $t[2]; print mktime(0, 0, 22, $t[3] - ($h < 22 ? 1 : 0), $t[4], $t[5])' "$now")" || die time "no clock"
rows="$(GH_TOKEN="$tok" limited "${CI_NIGHTLY_LIMIT_S:-120}" gh run list --repo "$repo" --workflow ci-runner.yml --limit 100 \
  --json createdAt,event,displayTitle --jq '.[] | [.createdAt, .event, .displayTitle] | @tsv' </dev/null 2>"$err")" ||
  die gh "the runs of ci-runner.yml could not be listed from $repo ($(tail -1 "$err" 2>/dev/null)); nothing was dispatched"
have="$(printf '%s\n' "$rows" | since="$since" kind="$kind" perl -MTime::Local -ne '
  next unless /^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)Z\t(schedule|workflow_dispatch)\tCI runner nightly=\Q$ENV{kind}\E$/;
  $n++ if timegm($6, $5, $4, $3, $2 - 1, $1) >= $ENV{since};
  END { print $n + 0 }')"
if [ "${have:-0}" -ge 1 ]; then
  echo "ci-nightly-watchdog: $have run(s) titled CI runner nightly=$kind since 22:00; nothing to do"
  exit 0
fi

# no run: dispatch it as the owner (scripts/ci-nightly.sh), and say so
if CI_REPO="$repo" CI_NIGHTLY_LOCK_HELD=1 bash "$HERE/ci-nightly.sh" "$kind" >/dev/null 2>&1; then
  if [ -e "$cache/nightly-standaside/$kind-$night" ]; then # it stood aside for a release run (exit 0): not a dispatch, and no alert
    said 0 "the $kind dispatch of $night stood aside for a release run; nothing dispatched"
    exit 0
  fi
  said 0 "no $kind run existed for $night; dispatched it"
  alert norun "no $kind run existed for the night of $night (no run of ci-runner.yml titled CI runner nightly=$kind since 22:00, nothing in logs/ci-nightly.log), so the watchdog dispatched it (nightly=$kind, ref main): scripts/ci-nightly-watchdog.sh"
  exit 0
fi
why="$(tail -1 "$log" 2>/dev/null | cut -c1-300)"
said 1 "no $kind run existed and the dispatch failed"
alert norun "no $kind run existed for the night of $night, and the watchdog's dispatch failed ($why): dispatch it by hand (gh workflow run ci-runner.yml --ref main -f nightly=$kind)"
exit 1
