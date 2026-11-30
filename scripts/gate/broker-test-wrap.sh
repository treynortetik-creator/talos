#!/usr/bin/env bash
# Runs a command under the land broker's seatbelt (scripts/gate/broker-test.sb). scripts/gate.sh puts it in front of every test step
# when GATE_TEST_WRAP names it, and only scripts/land-broker.sh sets that. A throwaway HOME, so a test that goes looking in ~ finds
# nothing of the owner's; the tool caches stay where they are (read and write), reached through the variables their tools read.
#
#   bash scripts/gate/broker-test-wrap.sh <command...>
#
# Environment in:
#   BROKER_REAL_HOME     the owner's home (default: HOME as this starts): what the profile protects, and where the caches are
#   BROKER_PRIVATE_LIST  the private personal-data list, denied wherever it is (default: none)
#   BROKER_PIN, BROKER_STATE, BROKER_LOG  the pinned checkout, the state folder and the log: denied for writing (defaults: none)
#   BROKER_SANDBOX_EXEC  the sandbox program (default sandbox-exec); a test points it at its own
# Exit: the command's; 71 when the sandbox cannot be started (never a pass: nothing runs unsandboxed).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_HOME="${BROKER_REAL_HOME:-${HOME:-}}"
[ -n "$REAL_HOME" ] || { echo "broker-test-wrap: no home to protect" >&2; exit 71; }
SBX="${BROKER_SANDBOX_EXEC:-sandbox-exec}"
command -v "$SBX" >/dev/null 2>&1 || { echo "broker-test-wrap: $SBX is not here: the tests do not run unsandboxed" >&2; exit 71; }
[ -f "$HERE/broker-test.sb" ] || { echo "broker-test-wrap: broker-test.sb is missing" >&2; exit 71; }
FAKE="$(mktemp -d "${TMPDIR:-/tmp}/broker-home.XXXXXX")" || { echo "broker-test-wrap: no temp folder for the throwaway home" >&2; exit 71; }
cleanup() { case "$FAKE" in */broker-home.??????*) [ -d "$FAKE" ] && [ ! -L "$FAKE" ] && rm -rf "$FAKE" ;; esac; }
trap cleanup EXIT
# the private list is denied to a test (it is the one file a test may never read), so a test never gets its name either: with it set,
# check-no-personal.sh stops on a rule file it cannot see. The gate's own personal step runs outside this wrapper and keeps it.
unset CHECK_EXTRA_RULES
# the broker's no-hooks setting (core.hooksPath=/dev/null through GIT_CONFIG_*) is for its own git and push; a test step that tests hooks
# must see git as it is (a hook a ref ships runs inside this profile, and the profile cannot be written to change them)
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
# the caches the tools read through HOME, pointed back at the real stores
export HOME="$FAKE"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$REAL_HOME/.cache}"
export npm_config_cache="${npm_config_cache:-$REAL_HOME/.npm}"
export BUN_INSTALL_CACHE_DIR="${BUN_INSTALL_CACHE_DIR:-$REAL_HOME/.bun/install/cache}"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$REAL_HOME/Library/Caches/ms-playwright}"
export COREPACK_HOME="${COREPACK_HOME:-$REAL_HOME/.cache/node/corepack}"
# the tree under test (the folder this runs in) and its git directories, as the disk names them (the profile matches real paths)
real() { if [ -n "$1" ] && [ -d "$(dirname "$1")" ]; then (cd "$(dirname "$1")" && printf '%s/%s\n' "$(pwd -P)" "$(basename "$1")"); else printf '%s\n' "${2:-/nonexistent/none}"; fi; }
# git by absolute path: this runs outside the profile, and PATH may hold a git a test planted
GITB="${GATE_GIT:-/usr/bin/git}"
[ -x "$GITB" ] || GITB=git
# a bare `git` in a test is that same real git, found first: /usr/bin/git is the xcrun launcher, which tries to write its database in the
# user temp folder (denied below) and prints an error on every call. The folder is write-denied with the other PATH folders.
case "$GITB" in /*) [ "$GITB" = /usr/bin/git ] || PATH="$(dirname "$GITB"):$PATH" ;; esac
WT_DIR="$("$GITB" rev-parse --show-toplevel 2>/dev/null)" || WT_DIR=""
COMMON_DIR="$("$GITB" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || COMMON_DIR=""
WT_GITDIR="$("$GITB" rev-parse --path-format=absolute --git-dir 2>/dev/null)" || WT_GITDIR=""
WT_DIR="$(real "$WT_DIR")"
COMMON_DIR="$(real "$COMMON_DIR")"
WT_GITDIR="$(real "$WT_GITDIR")"
case "$COMMON_DIR" in */.git) MAIN_TREE="${COMMON_DIR%/.git}" ;; *) MAIN_TREE=/nonexistent/none ;; esac
PIN_DIR="$(real "${BROKER_PIN:-}")"
COREPACK_CACHE="$(real "$REAL_HOME/.cache/node/corepack")"
# the user temp folder as the disk names it, with its trailing slash (xcrun keeps a database there)
XCRUN_TMP="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null)"
if [ -n "$XCRUN_TMP" ] && [ -d "$XCRUN_TMP" ]; then XCRUN_TMP="$(cd "$XCRUN_TMP" && pwd -P)/"; else XCRUN_TMP=/nonexistent/none/; fi
STATE_DIR="$(real "${BROKER_STATE:-}")"
LOG_FILE="$(real "${BROKER_LOG:-}")"
# Rules made now, from the paths of this run, added to the profile (a profile cannot loop over a list):
#  - no write to any folder above the protected paths, up to and including /: a rename of a parent (mv parent parent-old) and a
#    new folder swapped in would walk around every exact-path rule. Literal rules: a file can still be made inside any of them.
#  - no write into any folder of PATH (a planted git or pnpm would run later, outside the profile)
PROFILE="$FAKE/profile.sb"
cat "$HERE/broker-test.sb" >"$PROFILE" || { echo "broker-test-wrap: cannot make the profile" >&2; exit 71; }
quote_ok() { case "$1" in */*) ;; *) return 1 ;; esac; case "$1" in *\"* | *\\* | *$'\n'*) return 1 ;; esac; return 0; }
SEEN=$'\n'
deny_literal() { # deny_literal <path>: once
  quote_ok "$1" || { echo "broker-test-wrap: a protected path has a quote, backslash or newline in it: nothing runs" >&2; exit 71; }
  case "$SEEN" in *$'\n'"$1"$'\n'*) return 0 ;; esac
  SEEN="$SEEN$1"$'\n'
  printf '(deny file-write* (literal "%s"))\n' "$1" >>"$PROFILE"
}
for protected in "$PIN_DIR" "$COMMON_DIR" "$WT_GITDIR" "$WT_DIR" "$STATE_DIR" "$LOG_FILE" "$COREPACK_CACHE"; do
  case "$protected" in /nonexistent/*) continue ;; esac
  d="$protected"
  while :; do
    deny_literal "$d"
    [ "$d" = / ] && break
    d="$(dirname "$d")"
  done
done
OLDIFS="$IFS"
IFS=:
for dir in ${PATH:-}; do
  IFS="$OLDIFS"
  case "$dir" in /*) ;; *) continue ;; esac
  [ -d "$dir" ] || continue
  rd="$(cd "$dir" && pwd -P)" || continue
  quote_ok "$rd" || { echo "broker-test-wrap: a PATH folder has a quote, backslash or newline in it: nothing runs" >&2; exit 71; }
  printf '(deny file-write* (subpath "%s"))\n' "$rd" >>"$PROFILE"
done
IFS="$OLDIFS"
# no fixed path in the profile for a list that is not there: a name that matches nothing
"$SBX" -D "REAL_HOME=$REAL_HOME" -D "PRIVATE_LIST=${BROKER_PRIVATE_LIST:-/nonexistent/no-private-list}" \
  -D "PIN=$PIN_DIR" -D "WT=$WT_DIR" -D "COMMON=$COMMON_DIR" -D "MAIN_TREE=$MAIN_TREE" -D "STATE=$STATE_DIR" -D "LOG=$LOG_FILE" -D "XCRUN_TMP=$XCRUN_TMP" -f "$PROFILE" "$@" &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' INT TERM
wait "$child"
rc=$?
# a signal cut the wait short: the child's own status
kill -0 "$child" 2>/dev/null && { wait "$child"; rc=$?; }
exit "$rc"
