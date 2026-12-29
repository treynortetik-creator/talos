#!/usr/bin/env bash
# Tests install.sh against the packed app (ci.sh builds it): installs into a temp folder, twice (over an existing copy),
# with a private tmux session standing in for the agent, then the kept previous version and `--rollback`. Never installs to
# /Applications or ~/Applications, never opens the app, never changes login items: every run of install.sh here gets a temp
# HOME and stub `osascript`, `open`, `tmux` and `launchctl` in front of the real ones, so no real Talos is asked anything.
# Usage: install-test.sh <path to a built Talos.app>
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:?usage: install-test.sh <Talos.app>}"
INSTALL="$HERE/scripts/install.sh"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d)"
SOCK="talos-test-install-$$-$RANDOM"
TMUX_BIN="$(command -v tmux || true)"
cleanup() { [ -n "$TMUX_BIN" ] && "$TMUX_BIN" -L "$SOCK" kill-server 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
# The relay wait (relay-wait-test.sh) reads the Mac's Talos settings: keep a session's real app home out of these runs.
unset TALOS_APP_HOME
[ -n "$TMUX_BIN" ] && "$TMUX_BIN" -L "$SOCK" new-session -d -s agent -- sleep 300

# Stubs: a "running Talos" is the file $STUBRUN, and a quit removes it. tmux and launchctl only log: install.sh must never call them.
STUB="$T/stub"; mkdir -p "$STUB"
cat > "$STUB/osascript" <<'S'
#!/bin/bash
echo "osascript $2" >> "$STUBLOG"
case "$2" in
  *"is running"*) [ -e "$STUBRUN" ] && echo true || echo false ;;
  *"to quit"*) rm -f "$STUBRUN" ;;
esac
S
for name in open tmux launchctl; do printf '#!/bin/bash\necho "%s $*" >> "$STUBLOG"\n' "$name" > "$STUB/$name"; done
chmod +x "$STUB"/*
export STUBLOG="$T/stub.log" STUBRUN="$T/running"
: > "$STUBLOG"
FAKEHOME="$T/home"
mkdir -p "$FAKEHOME/.config/talos" "$FAKEHOME/Library/LaunchAgents"
echo '{"keep":"me"}' > "$FAKEHOME/.config/talos/desktop.json"
echo keep > "$FAKEHOME/Library/LaunchAgents/app.talos.desktop.plist"
run() { HOME="$FAKEHOME" PATH="$STUB:$PATH" bash "$INSTALL" "$@"; }

# Everything under a folder: names, sizes, times, link targets. Any rename, write or delete inside changes it. The folder's own
# time is left out: a refused run still takes and drops its lock there, which is not a change to anything kept.
snap() { find "$1" -mindepth 1 -exec stat -f '%N|%z|%m|%HT|%Y' {} + 2>/dev/null | LC_ALL=C sort | shasum | cut -d' ' -f1; }
build_of() { /usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$1/Contents/Info.plist" 2>/dev/null; }
verifies() { codesign --verify --strict "$1" 2>/dev/null; }
no_temp() { [ ! -e "$1/.Talos.app.new" ] && [ ! -e "$1/.Talos.app.old" ] && [ ! -e "$1/.Talos.app.lock" ] && [ ! -e "$1/.Talos.app.lock.takeover" ]; }

run --app "$APP" --dest "$T/dest" --no-open --no-quit >/dev/null 2>&1 && ok "installs" || bad "install failed"
verifies "$T/dest/Talos.app" && ok "installed copy verifies" || bad "installed copy does not verify"
[ "$(codesign -d -r- "$T/dest/Talos.app" 2>&1 | grep designated)" = "$(codesign -d -r- "$APP" 2>&1 | grep designated)" ] \
  && ok "same designated requirement as the build" || bad "designated requirement changed"
ln -s /Applications "$T/applink"
run --app "$APP" --dest "$T/applink/sub" --no-open --no-quit >/dev/null 2>&1
[ $? = 2 ] && ok "a symlink into /Applications is refused" || bad "a symlink into /Applications got through"
mkdir -p "$T/fake.app/Contents"; cp "$APP/Contents/Info.plist" "$T/fake.app/Contents/"
run --app "$T/fake.app" --dest "$T/d3" --no-open --no-quit >/dev/null 2>&1
[ $? = 1 ] && [ ! -e "$T/d3/Talos.app" ] && ok "an unsigned bundle is refused and nothing is installed" || bad "unsigned bundle was installed"

# --- the kept previous version and --rollback -------------------------------------------------------------------------------
# Two builds that differ: A and B are copies of the packed app with their own CFBundleVersion (B also carries a git sha),
# re-signed ad hoc so the fixtures never need a keychain. They are only ever copied and verified, never run.
variant() {  # variant <dir> <CFBundleVersion> [git sha] [bundle id]
  mkdir -p "$(dirname "$1")"
  ditto "$APP" "$1" || return 1
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $2" "$1/Contents/Info.plist" || return 1
  /usr/libexec/PlistBuddy -c "Delete :TalosGitSha" "$1/Contents/Info.plist" 2>/dev/null   # the packed app's own; A and C carry none
  [ -z "${3:-}" ] || /usr/libexec/PlistBuddy -c "Add :TalosGitSha string $3" "$1/Contents/Info.plist" || return 1
  [ -z "${4:-}" ] || /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $4" "$1/Contents/Info.plist" || return 1
  codesign --force -s - "$1" 2>/dev/null && verifies "$1"
}
A="$T/a/Talos.app" B="$T/b/Talos.app" C="$T/c/Talos.app"
variant "$A" 7001.1 && variant "$B" 7002.2 abc1234 && variant "$C" 7003.3 || { echo "  FAIL could not make the test bundles" >&2; exit 1; }
VA=7001.1 VB=7002.2 VC=7003.3
D="$T/roll"; CUR="$D/Talos.app"; PREV="$D/.Talos.app.previous"
state() { echo "$(build_of "$CUR")/$(build_of "$PREV")"; }

echo "rollback"
run --app "$A" --dest "$D" --no-open --no-quit >/dev/null 2>&1 || bad "install A failed"
before="$(snap "$D")"
OUT="$(run --rollback --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ "$(snap "$D")" = "$before" ] && ok "rollback with no previous exits 3 and changes nothing" || bad "rollback with no previous: exit $rc, or the folder changed"
OUT="$(run --app "$B" --dest "$D" --no-open --no-quit 2>&1)" || bad "install B over A failed"
[ "$(state)" = "$VB/$VA" ] && ok "install A then B: B is installed, A is kept as previous" || bad "after A then B: $(state)"
verifies "$CUR" && verifies "$PREV" && no_temp "$D" && ok "both verify, no temp bundles" || bad "A/B do not verify or left temp bundles"
: > "$STUBLOG"; home_before="$(snap "$FAKEHOME")"
OUT="$(run --rollback --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(state)" = "$VA/$VB" ] && ok "rollback: A is installed, B is kept as previous" || bad "after rollback: exit $rc, $(state)"
verifies "$CUR" && verifies "$PREV" && no_temp "$D" && ok "both verify after the rollback, no temp bundles" || bad "rollback left a bundle that does not verify, or temp bundles"
OUT="$(run --rollback --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(state)" = "$VB/$VA" ] && verifies "$CUR" && ok "rollback again goes forward: B is installed, A is kept" || bad "after the second rollback: exit $rc, $(state)"
head -c "$(wc -c < "$CUR/Contents/MacOS/Talos")" /dev/zero > "$CUR/Contents/MacOS/Talos"   # as a power cut leaves it
OUT="$(run --rollback --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(build_of "$CUR")" = "$VA" ] && verifies "$CUR" && ok "a damaged app is rolled back too: the kept version's signature decides" || bad "rollback of a damaged app: exit $rc, $(state): $OUT"
run --app "$B" --dest "$D" --no-open --no-quit >/dev/null 2>&1; [ "$(state)" = "$VB/$VA" ] || bad "could not get back to B over A: $(state)"
[ "$(snap "$FAKEHOME")" = "$home_before" ] && ok "two rollbacks left ~/.config/talos and the login item alone" || bad "a rollback changed something under HOME"
[ ! -s "$STUBLOG" ] && ok "two rollbacks ran no tmux, launchctl, osascript or open (--no-open --no-quit)" || bad "a rollback called: $(tr '\n' ';' < "$STUBLOG")"
cat > "$STUB/osascript.stuck" <<'S'
#!/bin/bash
case "$2" in *"is running"*) echo true ;; esac
S
mkdir -p "$T/stuck"; cp "$STUB/osascript.stuck" "$T/stuck/osascript"; chmod +x "$T/stuck/osascript"
printf '#!/bin/bash\nexit 0\n' > "$T/stuck/sleep"; chmod +x "$T/stuck/sleep"
before="$(snap "$D")"
HOME="$FAKEHOME" PATH="$T/stuck:$STUB:$PATH" bash "$INSTALL" --rollback --dest "$D" --no-open >/dev/null 2>&1; rc=$?
[ "$rc" = 6 ] && [ "$(snap "$D")" = "$before" ] && ok "a Talos that will not quit stops the rollback (exit 6) with nothing changed" || bad "rollback over a Talos that will not quit: exit $rc"
rm -f "$STUBRUN"
echo "rollback refusals (each one: non-zero, nothing changed)"
refused() {
  local label="$1" want="$2" before rc
  shift 2
  [ $# -gt 0 ] || set -- --rollback --dest "$D" --no-open --no-quit
  before="$(snap "$D")"
  run "$@" >/dev/null 2>&1; rc=$?
  [ "$rc" = "$want" ] && [ "$(snap "$D")" = "$before" ] && verifies "$CUR" && ok "$label" || bad "$label (exit $rc)"
}
SAVED="$T/saved-previous"
mv "$PREV" "$SAVED"; ditto "$SAVED" "$PREV"; echo tampered >> "$PREV/Contents/Info.plist"
refused "a previous whose Info.plist was changed is refused" 1
rm -rf "$PREV"; ln -s "$SAVED" "$PREV"
refused "a previous that is a link to a good Talos is refused" 4
rm -f "$PREV"; ditto "$SAVED" "$PREV"; mv "$PREV/Contents" "$T/real-contents"; ln -s "$T/real-contents" "$PREV/Contents"
refused "a previous whose Contents is a link is refused" 4
rm -rf "$PREV" "$T/real-contents"
variant "$PREV" 7009.9 "" com.example.other || bad "could not make the non-Talos bundle"
refused "a signed previous that is another app is refused" 4
rm -rf "$PREV"; ditto "$SAVED" "$PREV"
refused "--rollback through a symlink into /Applications is refused" 2 --rollback --dest "$T/applink/sub" --no-open --no-quit
# The installed Talos.app is not Talos: a rollback must not move it.
D2="$T/roll-other"; mkdir -p "$D2"; variant "$D2/Talos.app" 7009.9 "" com.example.other; ditto "$A" "$D2/.Talos.app.previous"
before="$(snap "$D2")"
run --rollback --dest "$D2" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 4 ] && [ "$(snap "$D2")" = "$before" ] && ok "a rollback over another app called Talos.app is refused, nothing changed" || bad "rollback replaced another vendor's Talos.app (exit $rc)"
rm -rf "$D2/Talos.app"; ln -s "$B" "$D2/Talos.app"; before="$(snap "$D2")"
run --rollback --dest "$D2" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 4 ] && [ "$(snap "$D2")" = "$before" ] && ok "a rollback over a Talos.app that is a link is refused, nothing changed" || bad "rollback replaced a linked Talos.app (exit $rc)"
echo "what is kept"
# The kept copy is replaced only by a good one: a current Talos that no longer verifies is dropped, the older good copy stays.
[ "$(state)" = "$VB/$VA" ] || bad "expected B over A before the broken-current case: $(state)"
echo tampered > "$CUR/Contents/Resources/added-later.txt"
OUT="$(run --app "$C" --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(state)" = "$VC/$VA" ] && verifies "$PREV" && no_temp "$D" && ok "installing over a Talos that no longer verifies keeps the older good previous (A), not the broken one" || bad "broken current: exit $rc, $(state)"
# A stray link at the kept name is replaced by the install; what it points at is untouched.
rm -rf "$PREV"; ln -s "$SAVED" "$PREV"; saved_before="$(snap "$SAVED")"
run --app "$B" --dest "$D" --no-open --no-quit >/dev/null 2>&1
[ "$(state)" = "$VB/$VC" ] && [ ! -L "$PREV" ] && [ "$(snap "$SAVED")" = "$saved_before" ] && ok "an install replaces a link at the kept name without following it" || bad "link at the kept name: $(state)"
run --app "$A" --dest "$D" --no-open --no-quit >/dev/null 2>&1; run --app "$B" --dest "$D" --no-open --no-quit >/dev/null 2>&1

echo "stopped midway"
# Each case starts from B installed, A kept. `after-move-aside` is the point between the two renames.
midway() {  # midway <label> <fault> <expected exit> <expected state> [install.sh args; default: the rollback]
  local label="$1" f="$2" want="$3" st="$4" rc; shift 4
  [ $# -gt 0 ] || set -- --rollback --dest "$D" --no-open --no-quit
  [ "$(state)" = "$VB/$VA" ] || { bad "$label: did not start from B over A ($(state))"; return; }
  TALOS_INSTALL_TEST_FAULT="$f" run "$@" >/dev/null 2>&1; rc=$?
  if [ "$rc" = "$want" ] && [ -d "$CUR" ] && verifies "$CUR" && verifies "$PREV" && [ "$(state)" = "$st" ] && no_temp "$D"; then ok "$label"
  else bad "$label: exit $rc (want $want), state $(state) (want $st), $(ls -A "$D" | tr '\n' ' ')"; fi
}
reset() { run --app "$A" --dest "$D" --no-open --no-quit >/dev/null 2>&1; run --app "$B" --dest "$D" --no-open --no-quit >/dev/null 2>&1; }
midway "a rollback that fails between the renames leaves B installed and verifying, A kept" after-move-aside 70 "$VB/$VA"
midway "a rollback that gets SIGTERM between the renames puts B back" term:after-move-aside 143 "$VB/$VA"
midway "an install that gets SIGTERM between the renames puts B back" term:after-move-aside 143 "$VB/$VA" --app "$C" --dest "$D" --no-open --no-quit
TALOS_INSTALL_TEST_FAULT=kill:after-swap run --rollback --dest "$D" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 137 ] && [ "$(build_of "$CUR")" = "$VA" ] && verifies "$CUR" && ok "a rollback killed right after the swap: A is installed and verifies" || bad "SIGKILL after the swap: exit $rc, $(ls -A "$D" | tr '\n' ' ')"
run --rollback --dest "$D" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && [ "$(state)" = "$VB/$VA" ] && no_temp "$D" && ok "the next rollback first keeps the set-aside copy (B), then swaps: B over A, nothing lost" || bad "rollback after SIGKILL after the swap: exit $rc, $(state)"

# SIGKILL cannot be caught: between the renames Talos.app is missing until install.sh runs again, which puts it back first.
TALOS_INSTALL_TEST_FAULT=kill:after-move-aside run --rollback --dest "$D" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 137 ] && [ ! -e "$CUR" ] && [ "$(build_of "$D/.Talos.app.old")" = "$VB" ] && [ "$(build_of "$PREV")" = "$VA" ] \
  && ok "SIGKILL between the renames: both bundles are still on disk (B set aside, A kept)" || bad "SIGKILL between renames: exit $rc, $(ls -A "$D" | tr '\n' ' ')"
OUT="$(run --rollback --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(state)" = "$VA/$VB" ] && verifies "$CUR" && verifies "$PREV" && no_temp "$D" && ok "the next rollback puts B back first, then rolls back: A over B, nothing lost" || bad "rollback after SIGKILL: exit $rc, $(state)"
reset
TALOS_INSTALL_TEST_FAULT=kill:mid-rotate run --app "$C" --dest "$D" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 137 ] && [ "$(build_of "$CUR")" = "$VC" ] && verifies "$CUR" && [ ! -e "$PREV" ] || bad "SIGKILL while keeping the old copy: exit $rc, $(ls -A "$D" | tr '\n' ' ')"
run --rollback --dest "$D" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && [ "$(state)" = "$VB/$VC" ] && no_temp "$D" && ok "an install killed while keeping the old copy: the next rollback still finds B and puts it back" || bad "rollback after SIGKILL mid-keep: exit $rc, $(state)"
# The copy set aside is the only way back: when it cannot be put back, it is kept, never deleted, and the run fails.
echo "a set-aside copy that cannot be put back"
reset
TALOS_INSTALL_TEST_FAULT=kill:after-move-aside run --app "$C" --dest "$D" --no-open --no-quit >/dev/null 2>&1
[ ! -e "$CUR" ] && [ "$(build_of "$D/.Talos.app.old")" = "$VB" ] || bad "could not set up an interrupted swap: $(ls -A "$D" | tr '\n' ' ')"
FAKEMV="$T/fakemv"; mkdir -p "$FAKEMV"
printf '#!/bin/bash\nfor a in "$@"; do case "$a" in */.Talos.app.old) exit 1 ;; esac; done\nexec /bin/mv "$@"\n' > "$FAKEMV/mv"; chmod +x "$FAKEMV/mv"
OUT="$(PATH="$FAKEMV:$PATH" run --app "$C" --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
[ "$rc" != 0 ] && [ ! -e "$CUR" ] && [ "$(build_of "$D/.Talos.app.old")" = "$VB" ] && verifies "$D/.Talos.app.old" && ok "a set-aside copy that cannot be put back is kept (not deleted) and the run fails (exit $rc)" || bad "failed put-back: exit $rc, $(ls -A "$D" | tr '\n' ' ')"
[ ! -e "$D/.Talos.app.lock" ] && ok "the lock is released" || bad "the lock was left behind"
run --app "$C" --dest "$D" --no-open --no-quit >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && [ "$(state)" = "$VC/$VB" ] && no_temp "$D" && ok "the next run (mv working again) puts the kept copy back and installs: C over B, nothing lost" || bad "run after the failed put-back: exit $rc, state $(state)"

[ ! -e "$FAKEHOME/Applications" ] && ok "the default destination was never used" || bad "something was installed into HOME/Applications"
if [ -n "$TMUX_BIN" ]; then
  "$TMUX_BIN" -L "$SOCK" has-session -t agent 2>/dev/null && ok "the tmux agent survived everything" || bad "the tmux agent died"
fi
exit $fail
