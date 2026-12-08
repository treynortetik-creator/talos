#!/bin/bash
# Installs the nightly lanes' LaunchAgents on the lead's Mac: the dispatch of the nightly (02:17) and of the hostile nightly (04:43), and
# their watchdogs (02:45, 05:10). docs/CI-MACHINES.md, "The nightly by hand, and on time".
#
#   bash scripts/ci-nightly-install.sh           copies the scripts and writes the four plists; prints the launchctl commands
#   bash scripts/ci-nightly-install.sh --load    the same, then runs them (bootout, then bootstrap, of each agent)
#
# Why a copy: the agents once ran scripts/ci-nightly.sh from ~/.cache/talos-ci/wt-nightly, a checkout. It was removed, launchd then
# failed every start with exit 78 (EX_CONFIG) before any script ran, and no night from 2026-11-30 was dispatched, with nobody told.
# So: the scripts the agents run are copies in ONE stable directory, CI_NIGHTLY_INSTALL_DIR (default ~/.talos-ci-launchd), that is
# neither under the CI cache (TALOS_CI_CACHE, default ~/.cache/talos-ci, which sweeps and cleanups own) nor inside a git worktree
# (which gets removed); the installer refuses both. The plists have no WorkingDirectory (a missing one fails the start the same way),
# and run a small guard, in the plist itself, that checks the script is there: when it is not, the guard writes a log line and an alert
# for the lead in <cache>/alerts (ci-alerts.sh watch passes it on) and exits 78. Re-run the installer after a change to the scripts.
# CI_REPO (else this checkout's github.com origin) goes into the plists. CI_NIGHTLY_AGENTS_DIR (default ~/Library/LaunchAgents) is for tests.
set -eu
load=0
case "${1:-}" in --load) load=1 ;; '') ;; *) echo "usage: ci-nightly-install.sh [--load]" >&2; exit 64 ;; esac
HERE="$(cd "$(dirname "$0")" && pwd)"
home="${HOME:?HOME is not set}"
cache="${TALOS_CI_CACHE:-$home/.cache/talos-ci}"
dir="${CI_NIGHTLY_INSTALL_DIR:-$home/.talos-ci-launchd}"
agents="${CI_NIGHTLY_AGENTS_DIR:-$home/Library/LaunchAgents}"
# shellcheck source=ci-runner/gh-account.sh
. "$HERE/ci-runner/gh-account.sh"
repo="${CI_REPO:-$(ci_gh_origin_repo "$HERE/..")}"
[ -n "$repo" ] || { echo "ci-nightly-install: no repository: set CI_REPO=<owner>/<name>" >&2; exit 1; }
for _p in "$home" "$cache" "$dir" "$agents"; do
  case "$_p" in /*) ;; *) echo "ci-nightly-install: $_p is not an absolute path" >&2; exit 1 ;; esac
done
case "$dir$cache$agents$repo" in *[\<\>\&\"\'\$\`\\]* | *$'\n'*) echo "ci-nightly-install: a path or name has a character a plist cannot carry safely" >&2; exit 1 ;; esac

# --load never puts a pretend HOME's agents into the real user's launchd: the same guard Chronos's installer asks (apps/chronos/launchd-guard.sh,
# read from this checkout, which is where the installer always runs from). Refused before anything is written. Missing guard = refused too.
if [ "$load" = 1 ]; then
  [ -f "$HERE/../apps/chronos/launchd-guard.sh" ] || { echo "ci-nightly-install: apps/chronos/launchd-guard.sh is missing; nothing was loaded and nothing was written" >&2; exit 13; }
  # shellcheck source=../apps/chronos/launchd-guard.sh
  . "$HERE/../apps/chronos/launchd-guard.sh"
  if chronos_launchd_refused; then
    echo "ci-nightly-install: nothing was loaded and nothing was written: this HOME ($home) is not your own home folder, and launchctl would load these agents into your real login session. Run it as yourself with your own HOME (or leave out --load)." >&2
    exit 13
  fi
fi

# physical <path>: the path with its existing part resolved (symlinks, /private), the rest as given
physical() {
  local p="$1" tail=""
  while [ ! -d "$p" ] && [ "$p" != / ]; do tail="/${p##*/}$tail" p="${p%/*}"; [ -n "$p" ] || p=/; done
  printf '%s%s' "$(cd "$p" && pwd -P)" "$tail"
}
pdir="$(physical "$dir")" pcache="$(physical "$cache")"
case "$pdir/" in "$pcache"/*) echo "ci-nightly-install: $dir is inside the CI cache ($cache), which sweeps and cleanups remove from; pick another CI_NIGHTLY_INSTALL_DIR" >&2; exit 1 ;; esac
up="$pdir"
while [ ! -d "$up" ]; do up="${up%/*}"; [ -n "$up" ] || up=/; done
if git -C "$up" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "ci-nightly-install: $dir is inside a git worktree, which can be removed; pick another CI_NIGHTLY_INSTALL_DIR" >&2
  exit 1
fi

mkdir -p "$dir/scripts/ci-runner" "$agents" "$home/Library/Logs"
files="ci-nightly.sh ci-nightly-watchdog.sh ci-runner/gh-account.sh ci-runner/nightly-lock.sh"
sha256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi; }
: > "$dir/.installed.$$"
for f in $files; do
  cp -f "$HERE/$f" "$dir/scripts/.$$.tmp" && chmod 755 "$dir/scripts/.$$.tmp" && mv -f "$dir/scripts/.$$.tmp" "$dir/scripts/$f"
  printf '%s  scripts/%s\n' "$(sha256 "$dir/scripts/$f")" "$f" >> "$dir/.installed.$$"
done
# the sha256 of each copy: ci-runner.sh nightly-check (every 10 minutes, from the checkout) alerts when the checkout's file has changed
mv -f "$dir/.installed.$$" "$dir/installed"

# The guard, run as `bash -c <guard> _ <script> <kind> <label>`: starts the script when it is there, else says so and exits 78
# (no & < > in it: it is XML text)
guard='s="$1"; k="$2"; l="$3"; if [ -f "$s" ]; then exec /bin/bash "$s" "$k"; fi
c="${TALOS_CI_CACHE:-$HOME}"; m="launchd could not start $l: $s is missing (reinstall: bash scripts/ci-nightly-install.sh from a checkout of main)"
mkdir -p "$c/alerts" "$c/logs"; echo "$(date "+%F %H:%M:%S") $k: exit 78: $m" &gt;&gt; "$c/logs/ci-nightly.log"
echo "$m" &gt; "$c/alerts/$(date +%s)-$$-launchd-$l.txt"; exit 78'

labels=()
write() { # <label> <script> <kind> <hour> <minute>
  local label="$1" script="$2" kind="$3" h="$4" m="$5" plist="$agents/$1.plist"
  cat > "$plist.tmp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>EnvironmentVariables</key>
	<dict>
		<key>CI_REPO</key>
		<string>$repo</string>
		<key>TALOS_CI_CACHE</key>
		<string>$cache</string>
	</dict>
	<key>Label</key>
	<string>$label</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>-c</string>
		<string>$guard</string>
		<string>_</string>
		<string>$dir/scripts/$script</string>
		<string>$kind</string>
		<string>$label</string>
	</array>
	<key>StandardErrorPath</key>
	<string>$home/Library/Logs/talos-ci-launchd.log</string>
	<key>StandardOutPath</key>
	<string>$home/Library/Logs/talos-ci-launchd.log</string>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Hour</key>
		<integer>$h</integer>
		<key>Minute</key>
		<integer>$m</integer>
	</dict>
</dict>
</plist>
PLIST
  ! command -v plutil >/dev/null 2>&1 || plutil -lint "$plist.tmp" >/dev/null
  mv -f "$plist.tmp" "$plist"
  labels+=("$label")
}
write com.talos.ci-nightly ci-nightly.sh nightly 2 17
write com.talos.ci-hostile ci-nightly.sh hostile 4 43
write com.talos.ci-watchdog-nightly ci-nightly-watchdog.sh nightly 2 45
write com.talos.ci-watchdog-hostile ci-nightly-watchdog.sh hostile 5 10

uid="$(id -u)"
echo "ci-nightly-install: scripts in $dir/scripts, agents in $agents (log: $home/Library/Logs/talos-ci-launchd.log)"
# --load: each agent on its own, so one that will not load leaves the others loaded. A bootstrap straight after a bootout can fail
# (launchd still tearing the job down, EIO), so it is tried again, CI_NIGHTLY_LOAD_TRIES times (5), CI_NIGHTLY_LOAD_PAUSE_S apart (1 s).
failed=0
for l in "${labels[@]}"; do
  if [ "$load" != 1 ]; then
    echo "launchctl bootout gui/$uid/$l 2>/dev/null; launchctl bootstrap gui/$uid $agents/$l.plist"
    continue
  fi
  launchctl bootout "gui/$uid/$l" 2>/dev/null || true
  try=1 ok=0 out=""
  while :; do
    if out="$(launchctl bootstrap "gui/$uid" "$agents/$l.plist" 2>&1)"; then ok=1; break; fi
    [ "$try" -lt "${CI_NIGHTLY_LOAD_TRIES:-5}" ] || break
    try=$((try + 1))
    sleep "${CI_NIGHTLY_LOAD_PAUSE_S:-1}"
  done
  if [ "$ok" = 1 ]; then echo "loaded $l (try $try)"; else echo "NOT loaded: $l after $try tries: $(printf '%s' "$out" | tail -1)" >&2; failed=$((failed + 1)); fi
done
[ "$failed" = 0 ] || { echo "ci-nightly-install: $failed agent(s) not loaded; run the printed bootstrap line for each by hand" >&2; exit 1; }
