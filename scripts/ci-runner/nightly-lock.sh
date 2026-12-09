# scripts/ci-runner/nightly-lock.sh: the lock scripts/ci-nightly.sh and scripts/ci-nightly-watchdog.sh share, so that a Mac waking from
# sleep (launchd fires the dispatch and its watchdog together) dispatches a night's run of a kind once. Sourced; no state of its own.
# The lock is a directory, <cache>/nightly-dispatch-lock/<kind>-<local date>, made with mkdir (atomic), with the holder's pid in it.
# It is held only while a dispatch is being tried, and released on exit. A lock whose holder is gone, or older than
# CI_NIGHTLY_LOCK_STALE_S (1800 s: longer than all the tries of ci-nightly.sh), is taken over.
# shellcheck shell=bash

ci_nl_dir() { printf '%s/nightly-dispatch-lock/%s-%s' "$1" "$2" "$3"; } # <cache> <kind> <night>
ci_nl_age() { perl -e 'print time - ((stat shift)[9] // time)' "$1" 2>/dev/null; }
# ci_nl_held <cache> <kind> <night>: 0 when another live process holds the lock (a lock nobody is working on is not held)
ci_nl_held() {
  local d pid age
  d="$(ci_nl_dir "$1" "$2" "$3")"
  [ -d "$d" ] || return 1
  age="$(ci_nl_age "$d")"
  case "$age" in '' | *[!0-9]*) age=0 ;; esac
  [ "$age" -lt "${CI_NIGHTLY_LOCK_STALE_S:-1800}" ] || return 1
  pid="$(cat "$d/pid" 2>/dev/null)"
  case "$pid" in '' | *[!0-9]*) [ "$age" -lt 60 ]; return ;; esac # the holder has not written its pid yet
  kill -0 "$pid" 2>/dev/null
}
# ci_nl_take <cache> <kind> <night>: 0 when this process now holds the lock; 1 when someone else does
ci_nl_take() {
  local d
  d="$(ci_nl_dir "$1" "$2" "$3")"
  mkdir -p "$1/nightly-dispatch-lock" 2>/dev/null || return 0 # a cache that cannot be written is no reason to skip the night
  if ! mkdir "$d" 2>/dev/null; then
    ! ci_nl_held "$@" || return 1
    rm -rf "$d" 2>/dev/null # a stale lock
    mkdir "$d" 2>/dev/null || return 1
  fi
  printf '%s\n' "$$" > "$d/pid" 2>/dev/null
  return 0
}
ci_nl_release() { # <cache> <kind> <night>
  local d
  d="$(ci_nl_dir "$1" "$2" "$3")"
  [ "$(cat "$d/pid" 2>/dev/null)" = "$$" ] || return 0
  rm -f "$d/pid" 2>/dev/null
  rmdir "$d" 2>/dev/null
  return 0
}
