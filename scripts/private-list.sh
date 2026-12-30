#!/usr/bin/env bash
# Sourced by publish-public.sh and release-cut.sh, so both check with the same private personal-data list.
# private_list <checkout>: sets PRIVATE_LIST and PRIVATE_DOCS (what check-no-personal.sh takes as CHECK_EXTRA_RULES and
# CHECK_PRIVATE_DOCS), or returns 1 when there is no list. Looked for in PUBLISH_PRIVATE_LIST, else the checkout's scripts folder, else the
# main checkout's (found the way pre-push.sh finds it: beside the common git dir, so a bare-repository layout works too).
private_list() {
  local here="$1/scripts" common main d
  common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || common=""
  main="${common:+$(dirname "$common")}"
  PRIVATE_LIST="${PUBLISH_PRIVATE_LIST:-}"
  if [ -z "$PRIVATE_LIST" ]; then
    if [ -f "$here/personal-denylist.txt" ]; then
      PRIVATE_LIST="$here/personal-denylist.txt"
    elif [ -n "$main" ] && [ -f "$main/scripts/personal-denylist.txt" ]; then
      PRIVATE_LIST="$main/scripts/personal-denylist.txt"
    fi
  fi
  [ -n "$PRIVATE_LIST" ] && [ -f "$PRIVATE_LIST" ] || return 1
  # check-no-personal.sh reads private-docs.txt beside itself; from a worktree, pass the main checkout's on as pre-push.sh does
  PRIVATE_DOCS="${CHECK_PRIVATE_DOCS:-}"
  if [ ! -f "$here/private-docs.txt" ] && [ -n "$main" ] && [ -f "$main/scripts/private-docs.txt" ]; then
    while IFS= read -r d || [ -n "$d" ]; do
      case "$d" in '' | '#'*) continue ;; esac
      PRIVATE_DOCS="${PRIVATE_DOCS:+$PRIVATE_DOCS:}$d"
    done < "$main/scripts/private-docs.txt"
  fi
}
