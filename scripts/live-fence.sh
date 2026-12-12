#!/usr/bin/env bash
# live-fence.sh -- <command...>: runs a test or tool command so it cannot quietly break the Talos install running on this Mac.
# Also a library: `. scripts/live-fence.sh` defines live_fence_run <command...> (a command or a shell function, run in this shell).
# A live install is present when the launchd job com.talos.supervise is loaded, or this repo (or the clone named by
# TALOS_LIVE_CLONE, default ~/Talos/talos-app) carries the .git/talos-live marker. With none, the command just runs.
# With one: (1) refuse if the environment points at the real Talos home (realpath, any case, plus the home named in the app's
# desktop.json), carries TALOS_APP_BRIDGE=1, a worker identity (TALOS_APP_WORKER_NONCE / _THREAD) or TALOS_GUI_TESTS=1, unless
# TALOS_LIVE_FENCE_OK=1; (2) record the invariants; (3) take a per-worktree lock; (4) run the command; (5) record again.
# ALERT (exit 67): the app's desktop.json hash changed, or the launchd job was loaded and no longer is. WARNING only (the command's
# own exit status stands): the job's pid, the bridge process, a password dialog (a Talos restart, an update or Touch ID are innocent).
# The config file is only hashed, never printed. Env for tests: TALOS_LIVE_FENCE_CONFIG (the desktop.json), TALOS_LIVE_CLONE,
# TALOS_LIVE_FENCE_NO_LOCK=1 (ci-local runs steps at once).
# Exit: the command's own status; 64 usage; 65 refused (environment); 66 refused (lock); 67 alert.

LF_LABEL=com.talos.supervise
lf_launchd() { launchctl list "$LF_LABEL" 2>/dev/null; }
lf_config() { printf '%s' "${TALOS_LIVE_FENCE_CONFIG:-$HOME/Library/Application Support/Talos/desktop.json}"; }

# lf_js <home|hash>: a small JS read of the app's desktop.json by bun or node (never python: macOS without the Command Line Tools has a
# /usr/bin/python3 stub that pops an install dialog). home: the env.TALOS_APP_HOME it names. hash: a sha256 of the file with the keys the
# running app rewrites in normal use removed (the whole `session` object: id, conversation_seen, previous_ids, ...; and the launch seal:
# confirmed_launch*, launch_trust), keys sorted. Prints a hash, never the contents. Returns 1 when no JS runtime is found.
lf_js() {
  local rt
  rt="$(command -v bun || command -v node)" || return 1
  LF_MODE="$1" LF_FILE="$(lf_config)" "$rt" -e '
const fs = require("fs"), crypto = require("crypto");
const sha = (x) => crypto.createHash("sha256").update(x).digest("hex");
let raw; try { raw = fs.readFileSync(process.env.LF_FILE); } catch { process.stdout.write(process.env.LF_MODE === "hash" ? "absent" : ""); process.exit(0); }
let j; try { j = JSON.parse(raw.toString()); } catch { if (process.env.LF_MODE === "hash") process.stdout.write("unparseable:" + sha(raw)); process.exit(0); }
if (process.env.LF_MODE === "home") { const h = j && j.env && j.env.TALOS_APP_HOME; process.stdout.write(typeof h === "string" ? h : ""); process.exit(0); }
const RUNTIME = new Set(["session", "confirmed_launch", "confirmed_launch_parts", "confirmed_launch_mac", "confirmed_launch_macs", "confirmed_launch_signer", "launch_trust"]);
const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
if (j && typeof j === "object") for (const k of RUNTIME) delete j[k];
process.stdout.write(sha(JSON.stringify(canon(j))));
' 2>/dev/null
}

# lf_norm <path>: the path made absolute, symlinks resolved as far as it exists (cd -P / pwd -P), . and .. folded, lower-cased; no
# python, no realpath(1). Returns 1 when it cannot be resolved (an existing folder it cannot enter): the caller fails closed.
lf_norm() {
  local lf_p="$1" lf_cur="" lf_c lf_next lf_parts
  case "$lf_p" in "~") lf_p="$HOME" ;; "~/"*) lf_p="$HOME/${lf_p#\~/}" ;; esac
  case "$lf_p" in /*) ;; *) lf_p="$PWD/$lf_p" ;; esac
  IFS=/ read -r -a lf_parts <<<"$lf_p"
  for lf_c in "${lf_parts[@]}"; do
    case "$lf_c" in
      "" | .) continue ;;
      ..) lf_cur="${lf_cur%/*}"; continue ;;
    esac
    lf_next="$lf_cur/$lf_c"
    if [ -e "$lf_next" ] || [ -L "$lf_next" ]; then
      if [ -d "$lf_next" ]; then lf_next="$(cd -P "$lf_next" 2>/dev/null && pwd -P)" || return 1; fi
    fi
    lf_cur="$lf_next"
  done
  printf '%s' "${lf_cur:-/}" | tr '[:upper:]' '[:lower:]'
}

# lf_bad_env: one line per reason the environment could reach the live install. Fails closed: a home it cannot resolve is a reason.
lf_bad_env() {
  local lf_v lf_val lf_n lf_real lf_r lf_custom
  [ "${TALOS_APP_BRIDGE:-}" = 1 ] && echo "TALOS_APP_BRIDGE=1 (inherited live-bridge flag)"
  [ -n "${TALOS_APP_WORKER_NONCE:-}" ] && echo "TALOS_APP_WORKER_NONCE is set (worker identity)"
  [ -n "${TALOS_APP_WORKER_THREAD:-}" ] && echo "TALOS_APP_WORKER_THREAD is set (worker identity)"
  [ "${TALOS_GUI_TESTS:-}" = 1 ] && echo "TALOS_GUI_TESTS=1 (window tests would drive the live app)"
  lf_real=("$HOME/.config/talos/app" "$HOME/.config/talos" "$HOME/Library/Application Support/Talos")
  if [ -f "$(lf_config)" ]; then
    if lf_custom="$(lf_js home)"; then
      [ -z "$lf_custom" ] || lf_real+=("$lf_custom")
    else
      echo "the app's desktop.json is there but neither bun nor node is on PATH to read the live home from it (refused, fail closed)"
    fi
  fi
  for lf_v in TALOS_APP_HOME TALOS_HOME; do
    lf_val="${!lf_v:-}"; [ -n "$lf_val" ] || continue
    if ! lf_n="$(lf_norm "$lf_val")"; then echo "$lf_v ($lf_val) could not be resolved (refused, fail closed)"; continue; fi
    for lf_r in "${lf_real[@]}"; do
      [ "$lf_n" = "$(lf_norm "$lf_r")" ] && { echo "$lf_v points at the real Talos home ($lf_val)"; break; }
    done
  done
}

lf_snapshot() {
  local lf_raw lf_pid lf_cfg lf_h
  lf_raw="$(lf_launchd)"
  if [ -n "$lf_raw" ]; then
    lf_pid="$(printf '%s' "$lf_raw" | sed -n 's/.*"PID" = \([0-9][0-9]*\);.*/\1/p' | head -1)"
    echo "launchd_loaded=yes"; echo "launchd_pid=${lf_pid:-none}"
  else
    echo "launchd_loaded=no"; echo "launchd_pid=none"
  fi
  # the bridge: its server.ts / cli.ts supervise command line anywhere under this user (under the SDK it is a grandchild of Main's claude)
  echo "bridge_pids=$(LC_ALL=C pgrep -u "$(id -u)" -f 'apps/bridge/src/(server|cli)\.ts' 2>/dev/null | sort -n | tr '\n' ',')"
  lf_cfg="$(lf_config)"
  if [ -f "$lf_cfg" ]; then lf_h="$(lf_js hash)" || lf_h=unhashed; else lf_h=absent; fi # runtime keys left out: the app saves them in normal use
  echo "config_sha256=$lf_h"
  if pgrep -x SecurityAgent >/dev/null 2>&1; then echo "password_dialog=up"; else echo "password_dialog=down"; fi
}

# lf_take_lock <dir>: mkdir is the lock; a dead holder's lock is taken over under a second mkdir guard, so two runs cannot both take it
lf_take_lock() {
  local lf_lock="$1" lf_holder
  mkdir "$lf_lock" 2>/dev/null && { echo "$$" > "$lf_lock/pid"; return 0; }
  lf_holder="$(cat "$lf_lock/pid" 2>/dev/null || true)"
  if [ -n "$lf_holder" ] && ! kill -0 "$lf_holder" 2>/dev/null && mkdir "$lf_lock.takeover" 2>/dev/null; then
    if [ "$(cat "$lf_lock/pid" 2>/dev/null)" = "$lf_holder" ]; then rm -rf "$lf_lock"; fi
    rmdir "$lf_lock.takeover"
    mkdir "$lf_lock" 2>/dev/null && { echo "$$" > "$lf_lock/pid"; return 0; }
    lf_holder=""
  fi
  echo "live-fence: REFUSED. Another fenced run (pid ${lf_holder:-unknown}) is already going in this worktree ($lf_lock)." >&2
  return 1
}

# live_fence_run <command...>: the whole fence. Returns the command's status, or 65, 66, 67.
live_fence_run() {
  local lf_loaded=0 lf_marker=0 lf_gc lf_bad lf_before lf_after lf_rc lf_lock lf_gd lf_diffs lf_alert=0 lf_cpid
  [ "${TALOS_LIVE_FENCE_ACTIVE:-}" = 1 ] && { "$@"; return $?; }
  [ -n "$(lf_launchd)" ] && lf_loaded=1
  lf_gc="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  [ -n "$lf_gc" ] && [ -f "$lf_gc/talos-live" ] && lf_marker=1
  [ -f "${TALOS_LIVE_CLONE:-$HOME/Talos/talos-app}/.git/talos-live" ] && lf_marker=1
  if [ "$lf_loaded" = 0 ] && [ "$lf_marker" = 0 ]; then TALOS_LIVE_FENCE_ACTIVE=1 "$@"; return $?; fi

  if [ "${TALOS_LIVE_FENCE_OK:-}" != 1 ]; then
    lf_bad="$(lf_bad_env)"
    if [ -n "$lf_bad" ]; then
      echo "live-fence: REFUSED. A live Talos install is on this Mac and this environment could break it:" >&2
      printf '%s\n' "$lf_bad" | sed 's/^/live-fence:   - /' >&2
      echo "live-fence: run it with a scratch home: env -u TALOS_APP_BRIDGE -u TALOS_APP_WORKER_NONCE -u TALOS_APP_WORKER_THREAD -u TALOS_GUI_TESTS TALOS_APP_HOME=\$(mktemp -d) ..." >&2
      echo "live-fence: or, if you know this is safe, TALOS_LIVE_FENCE_OK=1." >&2
      return 65
    fi
  fi

  lf_before="$(lf_snapshot)"
  lf_gd="$(git rev-parse --absolute-git-dir 2>/dev/null || echo .)"
  lf_lock="$lf_gd/live-fence.lock"
  if [ "${TALOS_LIVE_FENCE_NO_LOCK:-}" != 1 ]; then lf_take_lock "$lf_lock" || return 66; fi

  if [ "${LF_MAIN:-}" = 1 ]; then # as a command: forward TERM and INT to the child before the lock goes
    TALOS_LIVE_FENCE_ACTIVE=1 "$@" <&0 &
    lf_cpid=$!
    trap 'kill -TERM "$lf_cpid" 2>/dev/null' TERM INT
    wait "$lf_cpid"; lf_rc=$?
    trap - TERM INT
    kill -0 "$lf_cpid" 2>/dev/null && { wait "$lf_cpid"; lf_rc=$?; }
  else
    TALOS_LIVE_FENCE_ACTIVE=1 "$@"; lf_rc=$?
  fi
  [ "${TALOS_LIVE_FENCE_NO_LOCK:-}" = 1 ] || rm -rf "$lf_lock"

  lf_after="$(lf_snapshot)"
  [ "$lf_before" = "$lf_after" ] && return "$lf_rc"
  lf_diffs="$(diff <(printf '%s\n' "$lf_before") <(printf '%s\n' "$lf_after") | grep '^[<>]' | sed 's/^</live-fence:   before:/; s/^>/live-fence:   after: /')"
  case "$lf_diffs" in *config_sha256*) lf_alert=1 ;; esac
  case "$lf_before$lf_after" in *launchd_loaded=yes*launchd_loaded=no*) lf_alert=1 ;; esac
  if [ "$lf_alert" = 1 ]; then
    {
      echo "live-fence: ALERT. The live Talos install changed while this command ran (exit $lf_rc). Changed lines:"
      printf '%s\n' "$lf_diffs"
      echo "live-fence: restore: launchctl kickstart -k gui/$(id -u)/$LF_LABEL"
      echo "live-fence:   if it is not loaded: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$LF_LABEL.plist"
      echo "live-fence:   if the config hash changed: restore desktop.json from its backup; check 'git status' of the Talos home"
    } >&2
    return 67
  fi
  {
    echo "live-fence: warning (not a failure): a live-install detail changed while this command ran:"
    printf '%s\n' "$lf_diffs"
    echo "live-fence:   a Talos restart, an update or a Touch ID prompt does this; if Talos is deaf: launchctl kickstart -k gui/$(id -u)/$LF_LABEL"
  } >&2
  return "$lf_rc"
}

# run as a command (not sourced)
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  [ "${1:-}" = -- ] && shift
  [ "$#" -gt 0 ] || { echo "usage: live-fence.sh -- <command...>" >&2; exit 64; }
  LF_MAIN=1 live_fence_run "$@"
  exit $?
fi
