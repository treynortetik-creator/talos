#!/usr/bin/env bash
# The land broker: lands finished branches on main with no Claude session in the loop. A plain script, run by launchd every 5
# minutes (scripts/land-broker.plist.example) on a machine that holds the private personal-data list. docs/CI-MACHINES.md
# ("The land broker") says how it is installed, switched off and read.
#
#   scripts/land-broker.sh run --once [--dry]   one pass over the queue, then exit; --dry decides and prints, and changes nothing
#                                               (no results, no posts, no stamp, no gate, no push, no ready-ref delete)
#   scripts/land-broker.sh status               the queue, the ref in hand, and the last 10 results; exit 1 when origin is unreachable
#   scripts/land-broker.sh deliver <kind> <text>   one post: $LAND_BROKER_POST <text> (kind LANDED|REFUSED|STOPPED|...; LANDED and WAITING are
#                                               silent: LAND_BROKER_SILENT=1 in the command's environment, with LAND_BROKER_KIND);
#                                               unset = the line goes to the log only
#
# THE QUEUE. A machine pushes its finished branch to refs/heads/ready/<machine>/<name> on origin. Oldest tip commit first, one at
# a time. A ref whose tip already has a LANDED or REFUSED result is not picked again until the tip changes (a retry is a new tip).
# Per ref, the first failure stops it and says why (nothing is retried):
#   1. no stop ref (refs/fleet/stop/all, refs/fleet/stop/<name>): any content, any one of them: STOPPED. Checked again just before
#      the gate, and a third time by gate-push.sh itself under the push lease, just before the push (--stop-refs).
#   2. read-only checks in a throwaway worktree (<wt root>/broker-<name>): no merge commits, every commit carries a valid
#      Verified: trailer (scripts/verified-trailer.sh in the mode the pre-push hook uses: TALOS_VERIFIED_TRAILER, else `git config
#      talos.verifiedTrailer`, else observe: a miss is a log line, only enforce refuses), and the branch rebases onto origin/main.
#   2b. the checks-only stamp: origin holds refs/checks-ok/<tip>, a tag that names exactly this tip and the gate version it was made with
#      (scripts/gate/checks-stamp.sh: a hash of scripts/gate.sh and scripts/gate-inputs.txt): the gate of the merge base, the one the author
#      ran; or, for a change that edits either file, the tip's own, and only while main's two files are what they were at the merge base
#      (else REFUSED "the stamp is from an older gate than main's: rebase ..."). An origin that cannot be asked: WAITING. None, another
#      tip's, or an old gate's: REFUSED "no checks-only stamp for <tip7>: run scripts/gate.sh
#      --checks-only and push again". That refusal alone is not final for the tip (the stamp is pushed beside the same tip, so it is looked
#      at again each pass). A stamp is not a pass: steps 4 and 5 still run in full.
#   3. approval, for EVERY ready ref: a file $LAND_BROKER_APPROVE_DIR/<machine>__<name> (default ~/.talos-land/approve), one line
#      "<tip> <base>" (full shas), written on this Mac by whoever read the diff; a remote machine cannot write it. The folder and
#      the file must be this user's, not links, and not writable by group or others. It counts only when <tip> is the ready tip,
#      and when main moved past <base> without touching a gate input (main's scripts/gate-inputs.txt, read from main, never from
#      the ref: path-fold.sh). Otherwise WAITING ("main changed a gate input since the read" when that is why): not a result for
#      the tip, looked at again every pass, and posted silently once per tip. The broker never writes or deletes an approval.
#   4. the personal-data scan with the private list (scripts/check-ref-personal.sh, then scripts/stamp-personal-ok.sh): a list that
#      is missing or empty is REFUSED, never skipped. Hits are logged as file:line only; no post or ref line carries any.
#   5. the pre-land checks (tmp-sweep, setup-docs and pane-strings tests, biome, timing lint) under the heavy lock; the cheap ones also run
#      in `gate.sh --checks-only` on the author's machine (scripts/land-broker.test.ts keeps the two lists equal), and still run here,
#      then the gate (the tests run unwrapped; with LAND_BROKER_SEATBELT=1 they run inside the seatbelt, scripts/gate/broker-test.sb,
#      through GATE_TEST_WRAP; the push never does): scripts/gate.sh --push of the rebased tree, in a clean environment (env -i, as land.sh): --full when the ref
#      touches a gate input, apps/desktop/, e2e/ or a package.json, the fast gate otherwise. gate-push.sh owns the rebase, the
#      lease, the requeue when main moves, and the push; this script never pushes main itself.
#   6. LANDED only when gate.sh --push exits 0 AND the commit it pushed is on origin/main (fetched and checked, not assumed).
# What it pushes: main (through gate.sh --push), refs/personal-ok/<tip> (the stamp), refs/fleet/<machine> (one result line,
# scripts/fleet-state-push.sh), refs/fleet/land/<machine>/<name> (the same verdict for that ready ref, "<VERDICT> <tip7> <text>", on
# every LANDED or REFUSED; a failed push of it is a WARN line), and the deletion of the ready ref after LANDED (only while it still holds the tip it landed).
#
# Results: $STATE/results.tsv (epoch, <machine>/<name>, tip, LANDED|REFUSED|STOPPED|WAITING, one line); the fleet ref gets
# "broker: <machine>/<name> <VERDICT> <line>"; LANDED, REFUSED and STOPPED are posted. Every line is one line of printable ASCII, with
# home paths and token-like strings taken out, 160 characters at most on the ref.
#
# Helpers (the scan, the stamp, the trailer check, the fleet line, the heavy lock, the sandbox wrapper) run from a pinned checkout,
# $LAND_BROKER_PIN (default <wt root>/broker-pin), reset to origin/main at the start of each pass: never from the folder a session
# edits. A pass that cannot pin does nothing. A TERM or INT ends the pass at the next step and records INTERRUPTED for the ref in
# hand (picked again next pass, never posted as REFUSED); one that comes after the push is read from origin/main: LANDED.
#
# Kill switch: the file $LAND_BROKER_OFF (default ~/.config/talos/land-broker.off) stops the next tick, and is looked at between
# refs. refs/fleet/stop/all stops every landing on every machine. A pass already inside the gate ends at gate-push.sh's last look.
#
# Environment (all optional except the machine name; the defaults are what launchd uses):
#   TALOS_MACHINE (or LAND_BROKER_MACHINE)  this machine's fleet name; required, never guessed
#   LAND_BROKER_REPO     the checkout to fetch in and make worktrees from (default: the repository this script lives in)
#   LAND_BROKER_WT_ROOT  where the worktrees go (default ~/Documents/talos-wt); only broker-<name> folders it made itself go away
#   LAND_BROKER_STATE    results, logs, lock (default ~/.local/state/talos-land-broker)
#   LAND_BROKER_LOG      the log (default ~/Library/Logs/talos-land-broker.log), trimmed to 7 days at each pass
#   LAND_BROKER_OFF      the kill-switch file
#   LAND_BROKER_LIST     the private list (default: the one the gate finds: next to this script, in the repo, or the main checkout)
#   LAND_BROKER_POST     the post command, words split on spaces, the text added as the last argument
#   LAND_BROKER_GIT      the git the broker and its gate call (default: `xcrun --find git` at start, else /usr/bin/git; never a PATH lookup)
#   LAND_BROKER_PATH     PATH of the gate and the pre-land checks (default: the node on PATH, then the system directories)
#   LAND_BROKER_PRE_CMD, LAND_BROKER_PREPARE   the pre-land checks and the dependency step, as shell text (tests stub them)
#   LAND_BROKER_APPROVE_DIR  where the approval files are (default ~/.talos-land/approve)
#   LAND_BROKER_PIN      the pinned checkout the helpers run from (default <wt root>/broker-pin); made on first use
#   LAND_BROKER_SEATBELT=1  opt in to the seatbelt for the test steps (off by default: see docs/CI-MACHINES.md for why). Only then does
#                        this script set GATE_TEST_WRAP and BROKER_REAL_HOME. Everything else (pinned gate, no hooks, no install scripts,
#                        absolute git and pnpm, list copy removed, sweep checks) is on in both modes.
#   LAND_BROKER_TEST_WRAP  with the seatbelt on, the command words that wrap the test steps (default: bash <pin>/scripts/gate/broker-test-wrap.sh);
#                        only a test sets it (empty = none)
#   LAND_BROKER_KEEP_ENV space-separated names that pass through the clean environment into the gate (tests; nothing else does)
#   LAND_BROKER_ARTIFACTS where e2e/test-results is copied when an e2e or old-client run fails (default $STATE/artifacts)
# Runs on macOS's bash 3.2 (no associative arrays, mapfile or ${x,,}); BSD and GNU tools both.
# No `set -e`: every step that can fail is checked by name, as in the gate scripts, so a failure is a result and never a quiet exit.
set -uo pipefail
export LC_ALL=C
# No git hook of any repository runs for anything this script or its gate does: a ref's own .githooks/pre-push is the ref's code, and
# it must never run with the owner's keys. (git reads these before any config file; the gate inherits them through CLEAN_ENV.)
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
# git is always this file, here and in the gate (GATE_GIT, below): never whatever PATH finds first
# the real git, found once, now: `xcrun --find git` (the /usr/bin/git launcher reads a database in the user temp folder that a test could
# write), else /usr/bin/git. LAND_BROKER_GIT names one outright (tests).
GIT_BIN="${LAND_BROKER_GIT:-}"
if [ -z "$GIT_BIN" ]; then
  GIT_BIN=/usr/bin/git
  if [ -x /usr/bin/xcrun ]; then
    found="$(/usr/bin/xcrun --find git 2>/dev/null)" && [ -n "$found" ] && [ -x "$found" ] && GIT_BIN="$found"
  fi
fi
export GIT_BIN
git() { "$GIT_BIN" "$@"; }
export -f git
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${LAND_BROKER_REPO:-$(cd "$HERE/.." && pwd)}"
REMOTE=origin
[ -n "${HOME:-}" ] || { echo "land-broker: HOME is not set" >&2; exit 2; }
OFF_FILE="${LAND_BROKER_OFF:-$HOME/.config/talos/land-broker.off}"
STATE="${LAND_BROKER_STATE:-$HOME/.local/state/talos-land-broker}"
LOG="${LAND_BROKER_LOG:-$HOME/Library/Logs/talos-land-broker.log}"
WT_ROOT="${LAND_BROKER_WT_ROOT:-$HOME/Documents/talos-wt}"
ARTIFACTS="${LAND_BROKER_ARTIFACTS:-$STATE/artifacts}"
RESULTS="$STATE/results.tsv"
MACHINE="${LAND_BROKER_MACHINE:-${TALOS_MACHINE:-}}"
TAB="$(printf '\t')"
DRY=0
APPROVE_DIR="${LAND_BROKER_APPROVE_DIR:-$HOME/.talos-land/approve}"
PIN="${LAND_BROKER_PIN:-$WT_ROOT/broker-pin}"
HELP="$HERE" # where the helpers run from: the pinned checkout's scripts folder once a pass has pinned (pin_reset)
WT="" WT_NAME="" GATE_PID="" INTERRUPTED=0 LOCKED=0 LIST_USED=""

# ---- small helpers --------------------------------------------------------------------------------------------------------
iso_of() { date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "$1"; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# one line of printable ASCII, for the log
oneline() { printf '%s' "$*" | tr -c ' -~' ' ' | tr -s ' '; }
# clean <text> [max]: what may leave this machine in a post or a ref line: one printable-ASCII line, home and temp paths and
# token-like strings (an API key, a long hex or base64 run) taken out, at most <max> characters (default 200)
clean() {
  local t="$1" max="${2:-200}"
  printf '%s' "$t" | tr -c ' -~' ' ' | sed -E \
    -e 's#(gh[pousr]_|github_pat_|sk-|xox[a-z]-|AKIA)[A-Za-z0-9_-]+#<token>#g' \
    -e 's#(/Users|/home|/private|/var|/tmp|/Volumes)/[^ ]*#<path>#g' \
    -e 's#[A-Za-z0-9+/_=-]{32,}#<token>#g' \
    -e 's/  +/ /g; s/^ //; s/ $//' | cut -c1-"$max"
}
log() {
  local line
  line="$(now_iso) $(oneline "$*")"
  mkdir -p "$(dirname "$LOG")" 2>/dev/null
  printf '%s\n' "$line" >>"$LOG" 2>/dev/null || true
  printf '%s\n' "$line" >&2
}
die() { log "ERROR: $*"; exit "${2:-1}"; }
valid_machine() { printf '%s\n' "$1" | grep -Eqx '[a-z][a-z0-9-]{0,31}'; }
# the name of a ready ref (the part after ready/<machine>/): one folder name of plain characters, never a path or an option
# shellcheck source=scripts/fleet-names.sh
. "$HERE/fleet-names.sh" # the one name rule (also the pre-push hook's and fleet-stop.sh's): fleet_name_ok
valid_name() { fleet_name_ok "$1"; }
g() { git -C "$REPO" "$@"; }
# with_timeout <seconds> <cmd...>: the command's own status; 124 when it was cut off (its own process only: a post is one process)
with_timeout() {
  local secs="$1" pid watcher rc
  shift
  "$@" &
  pid=$!
  ( sleep "$secs"; kill -TERM "$pid" 2>/dev/null ) >/dev/null 2>&1 &
  watcher=$!
  wait "$pid"
  rc=$?
  kill "$watcher" 2>/dev/null
  wait "$watcher" 2>/dev/null
  [ "$rc" -lt 128 ] || [ "$rc" -eq 130 ] || rc=124
  return "$rc"
}

# ---- results, the fleet line, the post -------------------------------------------------------------------------------------
last_result() { # last_result <id> <tip>: "<verdict><TAB><text>" of the newest line for that ref and tip; nothing when none
  [ -f "$RESULTS" ] || return 0
  awk -F'\t' -v id="$1" -v sha="$2" '$2 == id && $3 == sha { v = $4 "\t" $5 } END { if (v != "") print v }' "$RESULTS"
}
# has_terminal <id> <tip>: 0 when that tip was LANDED or REFUSED once. The one refusal that is not final is "no checks-only stamp":
# the stamp is a ref pushed beside the same tip, so the answer to it comes without a new tip (it is looked at again each pass, and a
# repeat of the same line is neither written nor posted again: record)
has_terminal() {
  [ -f "$RESULTS" ] || return 1
  awk -F'\t' -v id="$1" -v sha="$2" '$2 == id && $3 == sha && ($4 == "LANDED" || ($4 == "REFUSED" && $5 !~ /^no checks-only stamp/)) { f = 1 } END { exit !f }' "$RESULTS"
}
cmd_deliver() { # deliver <kind> <text>
  local kind="${1:-}" text silent=0 rc
  local -a pc
  [ $# -ge 2 ] || { echo "usage: land-broker.sh deliver <kind> <text>" >&2; return 2; }
  text="$(clean "$2" 300)"
  if [ -z "${LAND_BROKER_POST:-}" ]; then
    log "post (log only, LAND_BROKER_POST is not set) [$kind]: $text"
    return 0
  fi
  case "$kind" in LANDED | WAITING) silent=1 ;; esac
  read -r -a pc <<<"$LAND_BROKER_POST"
  [ "${#pc[@]}" -gt 0 ] || { log "WARN: LAND_BROKER_POST holds no command"; return 1; }
  LAND_BROKER_KIND="$kind" LAND_BROKER_SILENT="$silent" with_timeout 90 "${pc[@]}" "$text" >>"$LOG" 2>&1
  rc=$?
  [ "$rc" = 0 ] || { log "WARN: the post command failed (exit $rc): [$kind] $text"; return 1; }
}
# record <id> <tip> <verdict> <text>: the result file first (so the tip is not picked again, whatever follows fails), then the
# fleet line, then the post. A result that says what the last one said is not written, pushed or posted again (a ref that waits
# is looked at every pass). Nothing at all in a dry run.
record() {
  local id="$1" tip="$2" verdict="$3" text line
  text="$(clean "$4" 140)"
  if [ "$DRY" = 1 ]; then echo "dry-run: $id ${tip:0:7}: $verdict $text"; return 0; fi
  if [ "$(last_result "$id" "$tip")" = "$verdict$TAB$text" ]; then
    log "$id ${tip:0:7}: still $verdict ($text)"
    return 0
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$(date +%s)" "$id" "$tip" "$verdict" "$text" >>"$RESULTS" ||
    log "ERROR: the result could not be written to $RESULTS: $id $verdict"
  log "$id ${tip:0:7}: $verdict $text"
  case "$verdict" in
    LANDED) line="broker: $id LANDED ${text%% *}" ;; # the sha that is on main (the text starts with it), not the ready ref's old tip
    STOPPED) line="broker: $id STOPPED $text" ;;
    *) line="broker: $id $verdict $text" ;;
  esac
  line="$(clean "$line" 160)"
  (cd "$REPO" && TALOS_MACHINE="$MACHINE" bash "$HELP/fleet-state-push.sh" -- "$line") >>"$LOG" 2>&1 ||
    log "WARN: the result line could not be pushed to refs/fleet/$MACHINE ($id $verdict)"
  # the durable per-ref result: refs/fleet/land/<machine>/<name>, for a verdict that closes the tip. Never fails the pass.
  case "$verdict" in
    LANDED | REFUSED)
      line="$(clean "$verdict ${tip:0:7} $text" 160)"
      (cd "$REPO" && TALOS_MACHINE="$MACHINE" bash "$HELP/fleet-state-push.sh" --land "$id" -- "$line") >>"$LOG" 2>&1 ||
        log "WARN: the result could not be pushed to refs/fleet/land/$id ($verdict)"
      ;;
  esac
  case "$verdict" in
    LANDED | REFUSED | STOPPED | WAITING) cmd_deliver "$verdict" "$id: $verdict $text" || true ;;
  esac
}

# ---- the single run, the kill switch, the worktrees ------------------------------------------------------------------------
# acquire_lock: one pass at a time. The decision (is a lock there, is its owner alive, take it over) is made while holding a flock on
# $STATE/run.guard, so two passes that both find a dead lock cannot both take it, and neither can move a live one: the kernel lets
# the guard go when its holder dies, so it is never left behind. Held for a moment, on fd 8, closed before anything else runs.
guard_take() { # 0 when this process holds the guard (waits up to 10 s)
  exec 8>"$STATE/run.guard" || return 1
  perl -MFcntl=:flock -e 'open(my $f, ">&=", 8) or exit 3; $SIG{ALRM} = sub { exit 4 }; alarm 10; flock($f, LOCK_EX) or exit 5' || { exec 8>&-; return 1; }
}
guard_drop() { exec 8>&-; }
acquire_lock() {
  local lock="$STATE/run.lock" pid="" started=""
  guard_take || { log "ERROR: the lock guard could not be taken (perl and flock are needed): this pass does nothing"; return 1; }
  if ! mkdir "$lock" 2>/dev/null; then
    pid="$(cat "$lock/pid" 2>/dev/null)"
    started="$(cat "$lock/started" 2>/dev/null)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && [ "$(ps -p "$pid" -o lstart= 2>/dev/null)" = "$started" ]; then
      guard_drop
      log "another pass is running (pid $pid): nothing to do"
      return 1
    fi
    log "the lock was left by a pass that is gone: taking it over"
    rm -rf "$lock"
    mkdir "$lock" 2>/dev/null || { guard_drop; log "the lock could not be taken over"; return 1; }
  fi
  printf '%s\n' "$$" >"$lock/pid"
  ps -p "$$" -o lstart= >"$lock/started" 2>/dev/null
  LOCKED=1
  guard_drop
  return 0
}
release_lock() {
  [ "$LOCKED" = 1 ] || return 0
  [ "$(cat "$STATE/run.lock/pid" 2>/dev/null)" = "$$" ] && rm -rf "$STATE/run.lock"
  LOCKED=0
}
kill_switch() { [ -e "$OFF_FILE" ]; }

# A worktree this script made is recorded in $STATE/made/<name> (its path); only a recorded path, under the worktree root, in a
# folder named broker-*, is ever removed, by git first. Nothing else is deleted by this script, here or anywhere.
wt_drop_named() { # wt_drop_named <name>
  local name="$1" path branch="landbroker/$1"
  # the path is built here from the validated name, never read from the state file (which only says that a worktree was made)
  if ! valid_name "$name" || [ "$name" = pin ]; then
    log "WARN: a state entry with a name that is not a plain name was left alone"
    return 0
  fi
  path="$WT_ROOT/broker-$name"
  case "$path/" in
    */../* | */./* | *//*)
      log "WARN: not removing $name's worktree: the worktree root has a dot segment or a double slash in it"
      return 0
      ;;
  esac
  if [ -d "$path" ] && [ ! -L "$path" ]; then
    g worktree remove --force "$path" >/dev/null 2>&1
    # git could not (a half-made folder): the guarded rest, never through a link
    if [ -d "$path" ] && [ ! -L "$path" ]; then rm -rf "$path"; fi
  fi
  rm -f "$STATE/made/$name"
  g worktree prune >/dev/null 2>&1
  g show-ref --verify -q "refs/heads/$branch" && g branch -D -q "$branch" >/dev/null 2>&1
  return 0
}
wt_drop() { [ -z "$WT_NAME" ] || wt_drop_named "$WT_NAME"; WT="" WT_NAME=""; }
wt_sweep_old() { # worktrees a dead pass left: the recorded ones
  local f
  for f in "$STATE"/made/*; do
    [ -f "$f" ] || continue
    wt_drop_named "$(basename "$f")"
  done
}
wt_make() { # wt_make <name> <tip>: 0 and WT set, or 1 with the reason in WT_WHY
  local name="$1" tip="$2" path="$WT_ROOT/broker-$1"
  mkdir -p "$WT_ROOT" "$STATE/made" || { WT_WHY="cannot make the worktree root"; return 1; }
  if [ -e "$path" ] || [ -L "$path" ]; then
    WT_WHY="the worktree folder broker-$name exists and is not one this broker made"
    return 1
  fi
  if ! g worktree add -q -B "landbroker/$name" "$path" "$tip" >/dev/null 2>&1; then
    g worktree prune >/dev/null 2>&1
    WT_WHY="git could not make the worktree"
    return 1
  fi
  printf '%s\n' "$path" >"$STATE/made/$name"
  WT="$path" WT_NAME="$name"
  return 0
}
# tree_pids <pid>: the pid and everything below it, found by parent (never by name). The gate is a tree (gate.sh, gate-push.sh,
# the test runners): a TERM to the top alone would leave the rest running, and a gate-push that is waiting on its child cannot act
# on a TERM until the child is gone.
tree_pids() {
  local c
  echo "$1"
  for c in $(pgrep -P "$1" 2>/dev/null); do tree_pids "$c"; done
}
kill_tree() {
  local x
  for x in $(tree_pids "$1"); do kill -TERM "$x" 2>/dev/null; done
}
cleanup() {
  [ -z "$GATE_PID" ] || kill_tree "$GATE_PID"
  wt_drop
  release_lock
}
on_signal() {
  INTERRUPTED=1
  [ -z "$GATE_PID" ] || kill_tree "$GATE_PID"
}

# ---- reading origin: stop refs, approve refs ------------------------------------------------------------------------------
# ref_message <local ref>: the message of what a fetched ref holds: a commit's or tag's subject, a blob's first line; one line
ref_message() {
  local typ msg=""
  typ="$(g cat-file -t "$1" 2>/dev/null)"
  case "$typ" in
    commit | tag) msg="$(g log -1 --format=%s "$1" 2>/dev/null)" ;;
    blob) msg="$(g cat-file -p "$1" 2>/dev/null | head -1)" ;;
  esac
  clean "$msg" 100
}
# stop_find <name>: 0 and STOP_SAYS="stopped by <ref> (<message>)" when refs/fleet/stop/all or refs/fleet/stop/<name> is on origin;
# 1 when neither is; 2 when origin cannot be asked (never "no stop")
stop_find() {
  local list ref found n=0 local_ref
  STOP_SAYS="" STOP_ALL=0
  list="$(g ls-remote "$REMOTE" refs/fleet/stop/all "refs/fleet/stop/$1" 2>/dev/null)" || return 2
  for ref in refs/fleet/stop/all "refs/fleet/stop/$1"; do
    n=$((n + 1))
    found="$(awk -v r="$ref" '$2 == r { print $1; exit }' <<<"$list")"
    [ -n "$found" ] || continue
    local_ref="refs/broker/stop/$n"
    g fetch -q --no-tags "$REMOTE" "+$ref:$local_ref" >/dev/null 2>&1 || true
    STOP_SAYS="stopped by $ref ($(ref_message "$local_ref"))"
    g update-ref -d "$local_ref" >/dev/null 2>&1
    [ "$n" != 1 ] || STOP_ALL=1
    return 0
  done
  return 1
}
# file_facts <path>: "<uid> <mode in octal> <f|d|l|o>" of the path itself (a link is reported as a link, not followed)
file_facts() {
  perl -e 'my @s = lstat($ARGV[0]) or exit 2; printf "%d %04o %s\n", $s[4], $s[2] & 07777, (-l _ ? "l" : -d _ ? "d" : -f _ ? "f" : "o")' "$1" 2>/dev/null
}
# approve_check <machine> <name> <tip> <list>: 0 when ~/.talos-land/approve/<machine>__<name> approves exactly this tip, and main has
# not changed a gate input since the base that was read. Else 1 with APPROVE_WHY, one line, for the WAITING result. The file is
# written on this Mac by whoever read the diff: it is looked at only when the folder and the file are this user's, are not links,
# and cannot be written by group or others. Read fresh each time, never cached.
approve_check() {
  local file="$APPROVE_DIR/$1__$2" tip="$3" list="$4" facts uid mode kind line atip abase me rc nl
  APPROVE_WHY=""
  me="$(id -u)"
  facts="$(file_facts "$APPROVE_DIR")" || { APPROVE_WHY="waiting for approval: file $1__$2 (tip ${tip:0:12})"; return 1; }
  read -r uid mode kind <<<"$facts"
  if [ "$kind" != d ] || [ "$uid" != "$me" ] || [ $((8#$mode & 8#022)) != 0 ]; then
    APPROVE_WHY="the approval folder is not safe to read (it must be a plain folder of this user, not writable by group or others)"
    return 1
  fi
  facts="$(file_facts "$file")" || { APPROVE_WHY="waiting for approval: file $1__$2 (tip ${tip:0:12})"; return 1; }
  read -r uid mode kind <<<"$facts"
  if [ "$kind" != f ] || [ "$uid" != "$me" ] || [ $((8#$mode & 8#022)) != 0 ]; then
    APPROVE_WHY="the approval file $1__$2 is not safe to read (a plain file of this user, not writable by group or others)"
    return 1
  fi
  [ "$(wc -c <"$file" 2>/dev/null | tr -d ' ')" -le 100 ] || { APPROVE_WHY="the approval file $1__$2 is not one line of two shas"; return 1; }
  nl="$(wc -l <"$file" | tr -d ' ')"
  line="$(head -1 "$file" 2>/dev/null)"
  if [ "$nl" -gt 1 ] || ! printf '%s\n' "$line" | grep -Eqx '[0-9a-f]{40} [0-9a-f]{40}'; then
    APPROVE_WHY="the approval file $1__$2 is not one line of two shas"
    return 1
  fi
  atip="${line%% *}"
  abase="${line##* }"
  if [ "$atip" != "$tip" ]; then
    APPROVE_WHY="the approval file $1__$2 is for another tip (this one is ${tip:0:12})"
    return 1
  fi
  if [ "$abase" != "$(g rev-parse "$REMOTE/main" 2>/dev/null)" ]; then
    # main moved since the diff was read: only a change to a gate input in between voids it
    ( cd "$REPO" && . "$HELP/path-fold.sh" && path_fold_range <(printf '%s\n' "$list") "$abase..$REMOTE/main" ) >/dev/null 2>&1
    rc=$?
    case "$rc" in
      1) ;;
      0) APPROVE_WHY="main changed a gate input since the read (approved against ${abase:0:12})"; return 1 ;;
      *) APPROVE_WHY="main moved since the read and the change could not be checked (exit $rc)"; return 1 ;;
    esac
  fi
  return 0
}

# ---- the pinned checkout the helpers run from -----------------------------------------------------------------------------------
# pin_reset: <pin> is a detached worktree of this repository at origin/main, made on first use and reset (files, untracked and
# ignored ones too) at the start of each pass. 0 and HELP set to its scripts folder; 1 and PIN_WHY when it cannot be made: the
# pass then does nothing, it never falls back to the folder a session edits.
pin_reset() {
  local want ours theirs
  PIN_WHY=""
  case "$PIN" in *[[:space:]]*) PIN_WHY="the pinned checkout path holds a space"; return 1 ;; esac
  want="$(g rev-parse -q --verify "refs/remotes/$REMOTE/main^{commit}" 2>/dev/null)" || { PIN_WHY="no origin/main to pin to"; return 1; }
  if [ -L "$PIN" ]; then PIN_WHY="the pinned checkout is a link"; return 1; fi
  if [ ! -e "$PIN" ]; then
    mkdir -p "$(dirname "$PIN")" 2>/dev/null
    g worktree prune >/dev/null 2>&1
    g worktree add -q --detach "$PIN" "$want" >/dev/null 2>&1 || { PIN_WHY="git could not make the pinned checkout"; return 1; }
  else
    ours="$(g rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
    theirs="$(git -C "$PIN" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
    if [ -z "$ours" ] || [ "$ours" != "$theirs" ]; then PIN_WHY="the pinned folder is not a checkout of this repository"; return 1; fi
    git -C "$PIN" -c core.hooksPath=/dev/null checkout -q -f --detach "$want" >/dev/null 2>&1 || { PIN_WHY="the pinned checkout could not be reset"; return 1; }
    git -C "$PIN" clean -fdxq >/dev/null 2>&1 || { PIN_WHY="the pinned checkout could not be cleaned"; return 1; }
  fi
  [ "$(git -C "$PIN" rev-parse HEAD 2>/dev/null)" = "$want" ] || { PIN_WHY="the pinned checkout is not at origin/main"; return 1; }
  [ -d "$PIN/scripts" ] || { PIN_WHY="the pinned checkout has no scripts folder"; return 1; }
  HELP="$PIN/scripts"
  return 0
}

# ---- the clean environment the gate runs in ---------------------------------------------------------------------------------
node_dir() { local n; n="$(command -v node 2>/dev/null)" && dirname "$n"; }
gate_path() {
  if [ -n "${LAND_BROKER_PATH:-}" ]; then printf '%s' "$LAND_BROKER_PATH"; return; fi
  local d
  d="$(node_dir)" || d=""
  printf '%s%s' "${d:+$d:}" "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.bun/bin:$HOME/.local/bin"
}
# clean_env: the environment land.sh gives the gate (env -i; nothing of the owner's thread, session or tokens), one NAME=value a
# line in CLEAN_ENV (an array)
build_env() {
  local n
  CLEAN_ENV=("HOME=$HOME" "USER=${USER:-$(id -un)}" "LOGNAME=${LOGNAME:-$(id -un)}" SHELL=/bin/bash TERM=dumb LANG=en_US.UTF-8
    "PATH=$(gate_path)" "TALOS_CI_CACHE=${TALOS_CI_CACHE:-$HOME/.cache/talos-ci-lane1}" TALOS_TEST_TIME_FACTOR=2
    "TALOS_MACHINE=$MACHINE" "TMPDIR=${TMPDIR:-/tmp}" GIT_TERMINAL_PROMPT=0
    GATE_CARRY=0 # every branch it lands is tested whole: no result carried over (scripts/gate/carry.sh)
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null "GATE_GIT=$GIT_BIN"
    "BROKER_PIN=$PIN" "BROKER_STATE=$STATE" "BROKER_LOG=$LOG")
  [ -z "${PNPM_BIN:-}" ] || CLEAN_ENV+=("PNPM=$PNPM_BIN")
  # the private list for the gate's own personal step (outside the seatbelt): the copy in the worktree is gone before any test
  [ -z "$LIST_USED" ] || CLEAN_ENV+=("CHECK_EXTRA_RULES=$LIST_USED")
  # the test steps run inside the seatbelt only when asked for (LAND_BROKER_SEATBELT=1): the gate (scripts/gate.sh twrap) puts this in
  # front of them. Only this script sets it. Off by default: nested sandboxes, the setuid ps and the hooks override break real tests.
  TEST_WRAP=""
  [ "${LAND_BROKER_SEATBELT:-}" != 1 ] || TEST_WRAP="${LAND_BROKER_TEST_WRAP-bash $HELP/gate/broker-test-wrap.sh}"
  if [ -n "$TEST_WRAP" ]; then
    CLEAN_ENV+=("GATE_TEST_WRAP=$TEST_WRAP" "BROKER_REAL_HOME=$HOME")
    [ -z "$LIST_USED" ] || CLEAN_ENV+=("BROKER_PRIVATE_LIST=$LIST_USED")
  fi
  for n in ${LAND_BROKER_KEEP_ENV:-}; do
    printf '%s\n' "$n" | grep -Eqx '[A-Za-z_][A-Za-z0-9_]*' || continue
    [ -z "${!n+x}" ] || CLEAN_ENV+=("$n=${!n}")
  done
}

# ---- one ref ----------------------------------------------------------------------------------------------------------------
PRE_DEFAULT='node_modules/.bin/vitest run --project scripts scripts/tmp-sweep.test.ts scripts/setup-docs-public.test.ts scripts/pane-strings.test.ts || { echo "broker: pre-land: the tmp-sweep, setup-docs or pane-strings tests failed"; exit 1; }
node_modules/.bin/biome check . --diagnostic-level=error || { echo "broker: pre-land: biome failed"; exit 1; }
node scripts/timing-lint.ts --changed origin/main || { echo "broker: pre-land: the timing lint failed"; exit 1; }'
PREPARE_DEFAULT='"$PNPM" install --frozen-lockfile --prefer-offline --ignore-scripts --ignore-pnpmfile --config.global-pnpmfile=' # a ref's install scripts and .pnpmfile.cjs are its code: none run; $PNPM is the real path found at the start of the pass
# fail_name <log>: the first failing test (or step) name in a gate log, else its last line; one clean line
fail_name() {
  local l
  l="$(grep -Em1 '^[[:space:]]*(FAIL|not ok|\(fail\))[[:space:]]' "$1" 2>/dev/null)"
  [ -n "$l" ] || l="$(grep -Em1 'REFUSED' "$1" 2>/dev/null)"
  [ -n "$l" ] || l="$(grep -v '^[[:space:]]*$' "$1" 2>/dev/null | tail -1)"
  clean "${l:-no output}" 120
}
keep_artifacts() { # keep_artifacts <name> <gate log>: e2e results of a failed e2e or old-client run, before the worktree goes
  local dest
  grep -qiE 'e2e|old-client' "$2" 2>/dev/null || return 0
  [ -d "$WT/e2e/test-results" ] || return 0
  dest="$ARTIFACTS/broker-$1-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$ARTIFACTS" && cp -R "$WT/e2e/test-results" "$dest" 2>/dev/null &&
    log "e2e results of $1 kept in $dest" || log "WARN: the e2e results of $1 could not be kept"
}
run_in_wt() { # run_in_wt <logfile> <cmd...>: the command in the worktree, in the clean environment, in the background, so a signal reaches it
  local lf="$1" rc
  shift
  build_env
  ( cd "$WT" && exec env -i "${CLEAN_ENV[@]}" "$@" ) >"$lf" 2>&1 </dev/null &
  GATE_PID=$!
  wait "$GATE_PID"
  rc=$?
  # a signal interrupted the wait: the child is told, and its real status is collected
  if [ "$INTERRUPTED" = 1 ]; then wait "$GATE_PID" 2>/dev/null; rc=$?; fi
  GATE_PID=""
  return "$rc"
}
# stamp_check <tip> <base>: the checks-only stamp of a ready ref (refs/checks-ok/<tip> on origin, made by scripts/gate/checks-stamp.sh from
# the pin). A stamp is not a pass: the gate below still runs. Returns 0 (good); 1 (no stamp, or one that is not this tip's or its gate's:
# STAMP_WHY is the one refusal line, the reason is in the broker log); 2 (origin could not be asked: STAMP_WHY is for a WAITING, as
# stop_find's 2); 3 (the change edits the gate and main's gate moved since it was cut: STAMP_WHY says to rebase).
# The gate version it must carry is the gate the author actually ran:
#   - a change that leaves scripts/gate.sh and scripts/gate-inputs.txt alone was checked with the gate of its merge base; a branch cut before
#     main's last gate edit is not refused for that (the broker's own rebase and gate are what keep it fresh);
#   - a change that edits either file was checked with its own tip's gate, and only when main's two files are still what they were at the
#     merge base: otherwise one edit to gate-inputs.txt would let an old gate.sh's stamp count, and the branch must rebase first.
stamp_check() {
  local tip="$1" base="$2" ref="refs/broker/checks-ok/$1" got want why="" rc f
  STAMP_WHY="no checks-only stamp for ${tip:0:7}: run scripts/gate.sh --checks-only and push again"
  g update-ref -d "$ref" >/dev/null 2>&1
  g ls-remote --exit-code "$REMOTE" "refs/checks-ok/$tip" </dev/null >/dev/null 2>&1
  rc=$?
  if [ "$rc" = 2 ]; then log "stamp ${tip:0:7}: no refs/checks-ok/$tip on $REMOTE"; return 1; fi
  if [ "$rc" != 0 ] || ! g fetch -q --no-tags "$REMOTE" "+refs/checks-ok/$tip:$ref" </dev/null >/dev/null 2>&1; then
    STAMP_WHY="the checks-only stamp could not be read from origin: nothing was started; picked again next pass"
    return 2
  fi
  got="$(cd "$REPO" && bash "$HELP/gate/checks-stamp.sh" form "$ref" "$tip" 2>/dev/null)" || why="the ref is not a stamp tag of this tip"
  if [ -z "$why" ]; then
    if [ -z "$(g diff --name-only "$base" "$tip" -- scripts/gate.sh scripts/gate-inputs.txt 2>/dev/null)" ]; then
      want="$(cd "$REPO" && bash "$HELP/gate/checks-stamp.sh" version "$base" 2>/dev/null)" || why="the gate version of the merge base could not be read"
    else
      for f in scripts/gate.sh scripts/gate-inputs.txt; do
        [ "$(g rev-parse "$REMOTE/main:$f" 2>/dev/null)" = "$(g rev-parse "$base:$f" 2>/dev/null)" ] && continue
        g update-ref -d "$ref" >/dev/null 2>&1
        log "stamp ${tip:0:7}: the change edits the gate and main's $f moved since it was cut"
        STAMP_WHY="the stamp is from an older gate than main's: rebase onto main, run scripts/gate.sh --checks-only, push again"
        return 3
      done
      want="$(cd "$REPO" && bash "$HELP/gate/checks-stamp.sh" version "$tip" 2>/dev/null)" || why="the gate version of the tip could not be read"
    fi
    [ -n "$why" ] || [ "$got" = "$want" ] || why="the stamp is from another gate version (stamp $got, wanted $want)"
  fi
  g update-ref -d "$ref" >/dev/null 2>&1
  [ -z "$why" ] && return 0
  log "stamp ${tip:0:7}: $why"
  return 1
}
# scan_ref <tip> <base>: the personal-data scan with the private list. Prints nothing; sets SCAN_SAYS. 0 clean; 1 refused.
scan_ref() {
  local tip="$1" base="$2" list="${LAND_BROKER_LIST:-}" out rc hits c
  SCAN_SAYS=""
  if [ -z "$list" ]; then
    for c in "$HERE/personal-denylist.txt" "$REPO/scripts/personal-denylist.txt"; do [ -f "$c" ] && { list="$c"; break; }; done
    if [ -z "$list" ]; then
      c="$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" && c="$(dirname "$c")/scripts/personal-denylist.txt" || c=""
      [ -n "$c" ] && [ -f "$c" ] && list="$c"
    fi
  fi
  LIST_USED="$list"
  # the two rule files the scan must run with: the generic list next to the scanner, and the private one. A missing or empty one is
  # a refusal: a scan with fewer rules than it should have is not a scan
  if [ -z "$list" ] || [ ! -s "$list" ] || ! grep -Evq '^[[:space:]]*(#|$)' "$list" 2>/dev/null; then
    SCAN_SAYS="no private list on this machine (or it holds no rule): the scan cannot run"
    return 1
  fi
  [ -s "$HELP/denylist.generic.txt" ] || { SCAN_SAYS="the generic rule list is missing: the scan cannot run"; return 1; }
  out="$(CHECK_REPO="$REPO" CHECK_EXTRA_RULES="$list" bash "$HELP/check-ref-personal.sh" "$tip" "$base" 2>/dev/null)"
  rc=$?
  if [ "$rc" != 0 ] || [ -n "$out" ]; then
    # file:line only, never the matched text: what sits between the leading sha12 and the trailing " [rule]"
    hits="$(printf '%s\n' "$out" | sed -En 's/^[0-9a-f]{12} (.*) \[[^]]*\]$/\1/p')"
    [ -z "$hits" ] || log "personal-scan hits (file:line only):"$'\n'"$hits"
    if [ "$rc" = 0 ] || [ "$rc" = 1 ]; then SCAN_SAYS="personal scan: $(printf '%s\n' "$out" | grep -c .) hit(s), listed as file:line in the broker log"
    else SCAN_SAYS="personal scan could not run (exit $rc)"; fi
    return 1
  fi
  if [ "$DRY" = 1 ]; then return 0; fi
  # the stamp script finds the private list only next to itself, in the repo it is told, or in the main checkout: the list this
  # scan used goes into the worktree (a gitignored file, gone with the worktree) so the stamp scans with the very same rules
  cp "$list" "$WT/scripts/personal-denylist.txt" 2>/dev/null || { SCAN_SAYS="the private list could not be placed for the stamp"; return 1; }
  out="$(bash "$HELP/stamp-personal-ok.sh" --repo "$WT" --remote "$REMOTE" "$tip" 2>&1)"
  rc=$?
  # the copy goes at once, whatever the stamp said: no test, install or hook of the ref may find the private list in its tree
  rm -f "$WT/scripts/personal-denylist.txt"
  [ ! -e "$WT/scripts/personal-denylist.txt" ] || { SCAN_SAYS="the private list copy could not be removed from the worktree"; return 1; }
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | sed -En '/^[^ ]+:[0-9]+$/p' | sed 's/^/stamp scan: /' >>"$LOG"
    SCAN_SAYS="the personal-ok stamp was refused: $(printf '%s\n' "$out" | head -1)"
    return 1
  fi
  return 0
}

# chk_int <id> <tip> <where>: 0 to go on. After a TERM or INT: the ref in hand is recorded INTERRUPTED (not terminal, not posted as a
# refusal: the next pass picks it again), its worktree goes, and 1 comes back; the caller ends the pass.
chk_int() {
  [ "$INTERRUPTED" = 1 ] || return 0
  record "$1" "$2" INTERRUPTED "the broker was told to stop (TERM or INT) $3; nothing was retried, picked again next pass"
  wt_drop
  rm -f "$STATE/current"
  return 1
}
# landed_on_main: 0 when the worktree's HEAD (the rebased commit the gate pushed) is on origin/main, fetched now, and is not just main
# as it was before the gate (a branch whose patches were all on main already has nothing to push). Sets LANDED_SHA.
landed_on_main() {
  LANDED_SHA="$(git -C "$WT" rev-parse HEAD 2>/dev/null)"
  g fetch -q --no-tags "$REMOTE" '+refs/heads/main:refs/remotes/origin/main' >/dev/null 2>&1
  [ -n "$LANDED_SHA" ] && [ "$LANDED_SHA" != "${MAIN_BEFORE:-}" ] && g merge-base --is-ancestor "$LANDED_SHA" "$REMOTE/main" 2>/dev/null
}
# land_done <id> <machine> <name> <tip>: the LANDED result of a pushed commit, and the ready ref goes while it still holds the tip
land_done() {
  local title
  title="$(git -C "$WT" log -1 --format=%s 2>/dev/null)"
  record "$1" "$4" LANDED "${LANDED_SHA:0:12} $title"
  g push -q --force-with-lease="refs/heads/ready/$2/$3:$4" "$REMOTE" ":refs/heads/ready/$2/$3" >/dev/null 2>&1 ||
    log "WARN: the ready ref of $1 was not deleted (it moved, or the push failed)"
}

# process_ref <id> <machine> <name> <tip>: 0 go on to the next ref, 9 stop the pass
process_ref() {
  local id="$1" name="$3" tip="$4" base full=0 rc glog pre prep names list sfind frc scan_rc
  local -a wr
  local -a gargs
  # 0. a ref with a result for this tip is done
  if has_terminal "$id" "$tip"; then return 0; fi
  # 1. STOP, first look (before a worktree exists: nothing has run)
  stop_find "$name"
  sfind=$?
  if [ "$sfind" = 2 ]; then record "$id" "$tip" WAITING "the stop refs could not be read from origin: nothing was started; picked again next pass"; return 9; fi
  if [ "$sfind" = 0 ]; then
    record "$id" "$tip" STOPPED "$STOP_SAYS"
    [ "$STOP_ALL" = 1 ] && return 9
    return 0
  fi
  if ! wt_make "$name" "$tip"; then record "$id" "$tip" WAITING "$WT_WHY"; return 0; fi
  chk_int "$id" "$tip" "before the checks" || return 9
  # 2. read-only checks
  base="$(g merge-base "$REMOTE/main" "$tip" 2>/dev/null)" || base=""
  if [ -z "$base" ]; then record "$id" "$tip" REFUSED "checks: no common history with main"; wt_drop; return 0; fi
  if [ "$base" = "$tip" ]; then record "$id" "$tip" REFUSED "checks: nothing to land, the tip is already on main"; wt_drop; return 0; fi
  if [ -n "$(g rev-list --merges "$base..$tip" 2>/dev/null)" ]; then
    record "$id" "$tip" REFUSED "checks: the branch holds a merge commit (rebase it onto main)"; wt_drop; return 0
  fi
  if ! (cd "$REPO" && printf '%s %s\n' "$tip" "$base" |
    TALOS_VERIFIED_MAX=2000 TALOS_VERIFIED_LOG="$STATE/verified-trailer.log" bash "$HELP/verified-trailer.sh") >>"$LOG" 2>&1; then
    record "$id" "$tip" REFUSED "checks: a commit lacks a valid Verified: trailer (named in the broker log)"; wt_drop; return 0
  fi
  chk_int "$id" "$tip" "during the checks" || return 9
  # the checks-only stamp: a branch that never ran scripts/gate.sh --checks-only does not get a lander pass in its place
  stamp_check "$tip" "$base"
  rc=$?
  case "$rc" in
    0) ;;
    2) record "$id" "$tip" WAITING "$STAMP_WHY"; wt_drop; return 0 ;;
    *) record "$id" "$tip" REFUSED "$STAMP_WHY"; wt_drop; return 0 ;;
  esac
  if ! git -C "$WT" -c core.hooksPath=/dev/null rebase -q "$REMOTE/main" >/dev/null 2>&1; then
    git -C "$WT" -c core.hooksPath=/dev/null rebase --abort >/dev/null 2>&1
    record "$id" "$tip" REFUSED "checks: the branch does not rebase onto main (a conflict)"; wt_drop; return 0
  fi
  # 3. gate inputs (main's list, folded names: scripts/path-fold.sh), and what needs the full gate
  list="$(g show "$REMOTE/main:scripts/gate-inputs.txt" 2>/dev/null)" && [ -n "$list" ] || {
    record "$id" "$tip" REFUSED "gate inputs: main has no scripts/gate-inputs.txt to read"; wt_drop; return 0
  }
  ( cd "$REPO" && . "$HELP/path-fold.sh" && path_fold_range <(printf '%s\n' "$list") "$base..$tip" ) >/dev/null 2>&1
  rc=$?
  case "$rc" in
    0) full=1 ;;
    1) ;;
    *) record "$id" "$tip" REFUSED "gate inputs: the changed files could not be checked (exit $rc)"; wt_drop; return 0 ;;
  esac
  # every ready ref needs an approval file (written on this Mac, after a read of the diff): the tip it names, and a main that has not
  # changed a gate input since
  if ! approve_check "$2" "$name" "$tip" "$list"; then
    record "$id" "$tip" WAITING "$APPROVE_WHY"
    wt_drop
    return 0
  fi
  chk_int "$id" "$tip" "before the scan" || return 9
  names="$(g diff -z --name-only --no-renames "$base" "$tip" 2>/dev/null | tr '\0' '\n')"
  if printf '%s\n' "$names" | grep -Eq '^(apps/desktop/|e2e/)|(^|/)package\.json$'; then full=1; fi
  # 4. the personal-data scan (the list must be there), and the stamp
  scan_ref "$tip" "$base"
  scan_rc=$?
  chk_int "$id" "$tip" "during the personal-data scan" || return 9
  if [ "$scan_rc" != 0 ]; then record "$id" "$tip" REFUSED "$SCAN_SAYS"; wt_drop; return 0; fi
  # 5. STOP, second look: right before the gate
  stop_find "$name"
  sfind=$?
  if [ "$sfind" != 1 ]; then
    [ "$sfind" = 0 ] && record "$id" "$tip" STOPPED "$STOP_SAYS" || record "$id" "$tip" WAITING "the stop refs could not be read from origin: nothing was started; picked again next pass"
    wt_drop
    [ "$sfind" = 2 ] && return 9
    [ "${STOP_ALL:-0}" = 1 ] && return 9
    return 0
  fi
  if [ "$DRY" = 1 ]; then
    echo "dry-run: $id ${tip:0:7}: would run the $([ "$full" = 1 ] && echo full || echo fast) gate and land it"
    wt_drop
    return 0
  fi
  mkdir -p "$STATE/logs"
  glog="$STATE/logs/gate-$name-${tip:0:7}.log"
  : >"$STATE/current" && printf '%s %s %s\n' "$id" "${tip:0:7}" "$(now_iso)" >"$STATE/current"
  # the dependencies, then the pre-land checks under the heavy lock (the gate takes its own: one heavy run at a time)
  prep="${LAND_BROKER_PREPARE:-$PREPARE_DEFAULT}"
  if [ -z "${LAND_BROKER_PREPARE:-}" ] && [ -z "${PNPM_BIN:-}" ]; then
    record "$id" "$tip" REFUSED "prepare: no pnpm on the gate's PATH, so the dependency step cannot run"; wt_drop; return 0
  fi
  run_in_wt "$glog.prep" bash -c "$prep"
  rc=$?
  chk_int "$id" "$tip" "while the dependencies were installed" || return 9
  if [ "$rc" != 0 ]; then
    record "$id" "$tip" REFUSED "prepare: $(fail_name "$glog.prep")"; wt_drop; rm -f "$STATE/current"; return 0
  fi
  pre="${LAND_BROKER_PRE_CMD:-$PRE_DEFAULT}"
  build_env
  wr=()
  [ -z "$TEST_WRAP" ] || read -r -a wr <<<"$TEST_WRAP" # the pre-land tests run inside the seatbelt too, when it is on
  ( cd "$WT" && TALOS_CI_CACHE="${TALOS_CI_CACHE:-$HOME/.cache/talos-ci-lane1}" exec bash "$HELP/heavy-lock.sh" run land-broker-pre -- env -i "${CLEAN_ENV[@]}" ${wr[@]+"${wr[@]}"} bash -c "$pre" ) >"$glog.pre" 2>&1 </dev/null &
  GATE_PID=$!
  wait "$GATE_PID"
  rc=$?
  [ "$INTERRUPTED" != 1 ] || { wait "$GATE_PID" 2>/dev/null; rc=$?; }
  GATE_PID=""
  chk_int "$id" "$tip" "during the pre-land checks" || return 9
  if [ "$rc" != 0 ]; then
    record "$id" "$tip" REFUSED "pre-land: $( (grep -m1 'pre-land' "$glog.pre" 2>/dev/null || fail_name "$glog.pre") | sed 's/^broker: //; s/^pre-land: //')"
    wt_drop; rm -f "$STATE/current"; return 0
  fi
  # the gate: gate.sh --push (rebase, gate, lease, push by sha, requeue), with the stop refs for its last look under the lease
  gargs=(bash "$HELP/gate.sh" --push) # the gate is the pinned one, run against the ref's tree (the folder it is run in)
  [ "$full" = 0 ] || gargs+=(--full)
  gargs+=(--stop-refs "refs/fleet/stop/all,refs/fleet/stop/$name")
  MAIN_BEFORE="$(g rev-parse "$REMOTE/main" 2>/dev/null)"
  run_in_wt "$glog" "${gargs[@]}"
  frc=$?
  rm -f "$STATE/current"
  if [ "$INTERRUPTED" = 1 ]; then
    # a signal in the gate: the push may already have happened. origin/main says which: LANDED if it holds the commit, else retryable
    if landed_on_main; then land_done "$id" "$2" "$name" "$tip"; else chk_int "$id" "$tip" "during the gate"; fi
    wt_drop
    return 9
  fi
  case "$frc" in
    0)
      if landed_on_main; then
        land_done "$id" "$2" "$name" "$tip"
      else
        record "$id" "$tip" REFUSED "gate: gate.sh --push said OK but its commit is not on origin/main"
      fi
      ;;
    4)
      record "$id" "$tip" STOPPED "$(grep -m1 'stopped by' "$glog" 2>/dev/null | sed 's/^gate-push: //' || echo 'stopped')"
      ;;
    5)
      record "$id" "$tip" WAITING "the stop refs could not be read at the last look before the push: nothing was pushed; picked again next pass"
      ;;
    *)
      keep_artifacts "$name" "$glog"
      record "$id" "$tip" REFUSED "gate: $(fail_name "$glog")"
      ;;
  esac
  wt_drop
  [ "$frc" = 4 ] && grep -q 'stopped by refs/fleet/stop/all' "$glog" 2>/dev/null && return 9
  return 0
}

# ---- one pass ---------------------------------------------------------------------------------------------------------------
queue_lines() { # "<tip> <machine>/<name>" lines, oldest tip commit first, from the refs the last fetch brought
  g for-each-ref --sort=refname --sort=committerdate --format='%(objectname) %(objecttype) %(refname)' refs/broker/ready/ 2>/dev/null
}
fetch_all() {
  g fetch -q --no-tags --prune "$REMOTE" '+refs/heads/main:refs/remotes/origin/main' '+refs/heads/ready/*:refs/broker/ready/*' </dev/null >>"$LOG" 2>&1
}
trim_log() {
  local cutoff
  [ -f "$LOG" ] || return 0
  cutoff="$(iso_of $(($(date +%s) - 7 * 86400)))"
  # Called by the pass that holds the lock. Rewrite only when the first timestamped line is older than 8 days, and keep 7: with no
  # gap the first line left after a trim is just inside the cutoff and the next pass trims again. An unconditional rewrite moves a
  # new file over the log and loses a line another pass has just appended (Q-LBD). A line without a timestamp (raw git stderr)
  # goes with the timestamped line before it (one before the first timestamp goes at the trim).
  if awk -v c="$(iso_of $(($(date +%s) - 8 * 86400)))" '$1 ~ /^[0-9][0-9][0-9][0-9]-/ { old = ($1 < c); exit } END { exit !old }' "$LOG" 2>/dev/null; then
    awk -v c="$cutoff" '$1 ~ /^[0-9][0-9][0-9][0-9]-/ { keep = ($1 >= c) } keep' "$LOG" >"$LOG.tmp.$$" 2>/dev/null && mv -f "$LOG.tmp.$$" "$LOG" 2>/dev/null
    rm -f "$LOG.tmp.$$"
  fi
  # a pass killed mid-trim leaves its temp file: one a day old goes
  find "$(dirname "$LOG")" -maxdepth 1 -type f -name "$(basename "$LOG").tmp.*" -mtime +1 -exec rm -f {} + 2>/dev/null
  # the gate logs of a ref, a week old, in the state folder only
  if [ -d "$STATE/logs" ]; then find "$STATE/logs" -maxdepth 1 -type f -name 'gate-*' -mtime +7 -exec rm -f {} + 2>/dev/null; fi
}
cmd_run() {
  local once=0 a n=0 tip typ ref rest machine name id rc=0 outcome
  for a in "$@"; do
    case "$a" in
      --once) once=1 ;;
      --dry) DRY=1 ;;
      *) echo "usage: land-broker.sh run --once [--dry]" >&2; return 2 ;;
    esac
  done
  [ "$once" = 1 ] || { echo "usage: land-broker.sh run --once [--dry]  (one pass per run; launchd is the loop)" >&2; return 2; }
  valid_machine "$MACHINE" || die "set TALOS_MACHINE to this machine's fleet name (one lowercase word)" 2
  mkdir -p "$STATE" 2>/dev/null && chmod 700 "$STATE" 2>/dev/null
  [ -d "$STATE" ] || die "cannot make the state folder"
  if kill_switch; then
    log "the kill switch is on ($(basename "$OFF_FILE")): nothing to do"
    echo "off $(now_iso)" >"$STATE/last-pass"
    [ "$DRY" = 0 ] || echo "dry-run: the kill switch is on: a real run would do nothing"
    return 0
  fi
  acquire_lock || return 0
  trap cleanup EXIT
  trap 'on_signal' INT TERM
  trim_log # the lock winner only, and after the traps, so a signal during the trim still releases the lock
  wt_sweep_old
  if ! fetch_all; then
    log "ERROR: cannot fetch from $REMOTE: the queue could not be read"
    echo "error: cannot reach origin $(now_iso)" >"$STATE/last-pass"
    return 1
  fi
  if ! pin_reset; then
    log "ERROR: $PIN_WHY: nothing runs"
    echo "error: $PIN_WHY $(now_iso)" >"$STATE/last-pass"
    return 1
  fi
  # the package manager the install step runs, found once now by the gate's PATH and named by its real path: the step never looks it up
  PNPM_BIN="$(PATH="$(gate_path)" command -v pnpm 2>/dev/null)" && PNPM_BIN="$(perl -MCwd=abs_path -e 'print abs_path(shift)' "$PNPM_BIN" 2>/dev/null)" || PNPM_BIN=""
  if [ "$INTERRUPTED" = 1 ]; then echo "interrupted $(now_iso)" >"$STATE/last-pass"; return 0; fi
  if [ -z "$(queue_lines)" ]; then
    echo "ok: empty queue $(now_iso)" >"$STATE/last-pass"
    [ "$DRY" = 0 ] || echo "dry-run: the queue is empty"
    return 0
  fi
  outcome="ok"
  while read -r tip typ ref; do
    [ -n "${ref:-}" ] || continue
    rest="${ref#refs/broker/ready/}"
    machine="${rest%%/*}"
    name="${rest#*/}"
    if [ "$typ" != commit ] || [ "$machine" = "$rest" ] || ! valid_machine "$machine" || ! valid_name "$name" || [ "$name" = pin ]; then
      log "skipped a ready ref that is not ready/<machine>/<name> of plain characters on a commit"
      continue
    fi
    id="$machine/$name"
    if kill_switch; then log "the kill switch went on: the pass ends"; outcome="off"; break; fi
    # a fresh main for each ref: the second ref rebases on the first
    g fetch -q --no-tags "$REMOTE" '+refs/heads/main:refs/remotes/origin/main' >/dev/null 2>&1 || { log "ERROR: cannot fetch main"; outcome="error: cannot fetch main"; rc=1; break; }
    n=$((n + 1))
    process_ref "$id" "$machine" "$name" "$tip"
    [ "$?" != 9 ] || { outcome="stopped"; break; }
    [ "$INTERRUPTED" = 0 ] || break
  done < <(queue_lines)
  echo "$outcome, $n ref(s) looked at $(now_iso)" >"$STATE/last-pass"
  return "$rc"
}

# ---- status ---------------------------------------------------------------------------------------------------------------
cmd_status() {
  local tip typ ref rest id last v t n=0 rc=0 lp
  echo "land broker, machine ${MACHINE:-unknown}"
  if kill_switch; then echo "kill switch: ON ($(basename "$OFF_FILE") exists): nothing is landed"; else echo "kill switch: off"; fi
  lp="$(cat "$STATE/last-pass" 2>/dev/null)"
  echo "last pass: ${lp:-none yet}"
  if [ -f "$STATE/current" ] && [ -d "$STATE/run.lock" ] && kill -0 "$(cat "$STATE/run.lock/pid" 2>/dev/null)" 2>/dev/null; then
    echo "in hand: $(cat "$STATE/current")"
  else
    echo "in hand: none"
  fi
  if g fetch -q --no-tags --prune "$REMOTE" '+refs/heads/ready/*:refs/broker/ready/*' </dev/null >/dev/null 2>&1; then
    echo "queue (oldest first):"
    while read -r tip typ ref; do
      [ -n "${ref:-}" ] || continue
      rest="${ref#refs/broker/ready/}"
      id="$rest"
      last="$(last_result "$id" "$tip")"
      if [ -z "$last" ]; then v="ready" t=""
      else v="${last%%$TAB*}" t="${last#*$TAB}"; fi
      case "$v" in
        REFUSED) v="refused (tip unchanged: not retried)" ;;
        LANDED) v="landed (ready ref still there)" ;;
      esac
      echo "  $id ${tip:0:7} $v${t:+: $t}"
      n=$((n + 1))
    done < <(queue_lines)
    [ "$n" -gt 0 ] || echo "  (empty)"
  else
    echo "queue: cannot reach origin, so it cannot be read"
    rc=1
  fi
  echo "last 10 results:"
  if [ -s "$RESULTS" ]; then
    tail -n 10 "$RESULTS" | while IFS="$TAB" read -r ts id tip v t; do
      echo "  $(iso_of "$ts") $id ${tip:0:7} $v $t"
    done
  else
    echo "  (none yet)"
  fi
  return "$rc"
}

case "${1:-}" in
  run) shift; cmd_run "$@"; exit $? ;;
  status) cmd_status; exit $? ;;
  deliver) shift; cmd_deliver "$@"; exit $? ;;
  *)
    echo "usage: land-broker.sh run --once [--dry] | status | deliver <kind> <text>" >&2
    exit 2
    ;;
esac
