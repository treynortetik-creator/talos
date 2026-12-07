#!/usr/bin/env bash
# test-plugin-ensure.sh -- `plugin-release.py ensure`: builds and activates the sealed kit release only when it is needed.
# Temp folders only: a tiny kit source and a vendor folder under a temp dir; the real ~/.local/share/talos is never read or written.
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
SB="$(mktemp -d)" || exit 2
SB="$(cd "$SB" && pwd -P)" || exit 2
trap 'chmod -R u+w "$SB" 2>/dev/null; rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME"; talos_test_sandbox "$SB"
PR="$KIT/scripts/plugin-release.py"
SRC="$SB/src"; V="$SB/vendor"
mkdir -p "$SRC/hooks" "$SRC/bin"
echo 1.0.0-ensure > "$SRC/VERSION"; echo 'print(1)' > "$SRC/hooks/a.py"; printf '#!/bin/sh\n' > "$SRC/bin/t"
ens(){ python3 "$PR" ensure --source "$SRC" --vendor "$V" "$@" 2>&1; }
# a stamp of everything on disk under the vendor: names, link targets, modification times
snap(){ python3 - "$V" <<'PY'
import os, sys
for dp, dn, fn in os.walk(sys.argv[1]):
    for n in sorted(dn + fn):
        p = os.path.join(dp, n)
        print(p, os.readlink(p) if os.path.islink(p) else "", os.lstat(p).st_mtime_ns)
PY
}
target(){ readlink "$V/current" 2>/dev/null; }
nrel(){ ls "$V/releases" 2>/dev/null | grep -c . ; }

out="$(ens)"; rc=$?
{ [ "$rc" = 0 ] && [ "$out" = "kit release 1.0.0-ensure built and activated" ] && [ "$(target)" = releases/1.0.0-ensure ] && [ -f "$V/current/talos-kit/.talos-release" ]; } \
  && ok "no current: builds a sealed release and activates it" || no "missing current" "rc=$rc out=$out target=$(target)"

S1="$(snap)"; sleep 1; out="$(ens)"; rc=$?; S2="$(snap)"
{ [ "$rc" = 0 ] && [ "$out" = "the sealed kit release is already active" ] && [ "$S1" = "$S2" ] && [ "$(nrel)" = 1 ]; } \
  && ok "second run: one stable line, nothing on disk changed (not even a modification time)" || no "second run" "rc=$rc out=$out"
out="$(ens --activate)"; S3="$(snap)"
{ [ "$out" = "the sealed kit release is already active" ] && [ "$S1" = "$S3" ]; } && ok "--activate on an active release is the same no-op" || no "--activate no-op" "$out"

rm "$V/current"; ln -s releases/gone "$V/current"
out="$(ens)"; rc=$?
{ [ "$rc" = 0 ] && [ "$out" = "kit release 1.0.0-ensure activated" ] && [ "$(target)" = releases/1.0.0-ensure ] && [ "$(nrel)" = 1 ]; } \
  && ok "dangling current: repaired without a second release" || no "dangling" "rc=$rc out=$out target=$(target)"

echo 'print(2)' > "$SRC/hooks/a.py"; echo 1.0.1-ensure > "$SRC/VERSION"
S1="$(snap)"; out="$(ens --dry-run)"; S2="$(snap)"
{ [ "$out" = "would build kit release 1.0.1-ensure" ] || [ "${out#would build kit release 1.0.1-ensure;}" != "$out" ]; } && [ "$S1" = "$S2" ] \
  && ok "--dry-run says what it would do and writes nothing" || no "dry-run" "$out"
out="$(ens)"; rc=$?
{ [ "$rc" = 0 ] && [[ "$out" == *"kit release 1.0.1-ensure built"* ]] && [ "$(target)" = releases/1.0.0-ensure ] && [ "$(nrel)" = 2 ] && [[ "$out" == *"--activate"* ]]; } \
  && ok "a changed source builds the new release but leaves current on the older one (an owner's rollback survives), and says so" || no "rollback kept" "rc=$rc out=$out target=$(target)"
out="$(ens --dry-run --activate)"; [ "$out" = "would activate kit release 1.0.1-ensure" ] && ok "--dry-run --activate on a built release: would activate" || no "dry-run activate" "$out"
out="$(ens --activate)"; rc=$?
{ [ "$rc" = 0 ] && [ "$out" = "kit release 1.0.1-ensure activated" ] && [ "$(target)" = releases/1.0.1-ensure ]; } \
  && ok "--activate moves current to the new release" || no "--activate" "rc=$rc out=$out"
out="$(ens)"; [ "$out" = "the sealed kit release is already active" ] && ok "then a plain run is the no-op again" || no "no-op after activate" "$out"

chmod -R u+w "$V"; rm -rf "$V"; out="$(ens --dry-run)"; { [ "$out" = "would build and activate kit release 1.0.1-ensure" ] && [ ! -e "$V" ]; } \
  && ok "--dry-run on an empty vendor: would build and activate, creates nothing" || no "dry-run empty" "$out"

ens >/dev/null
echo 'print(3)' > "$SRC/hooks/a.py"   # same VERSION, different content (kit/VERSION is rarely bumped): never an error, never touched (R1-1)
NOTE="kit release 1.0.1-ensure is sealed with other content; bump kit/VERSION to ship the change"
S1="$(snap)"; out="$(ens)"; rc=$?; S2="$(snap)"
{ [ "$rc" = 0 ] && [ "$out" = "$NOTE" ] && [ "$S1" = "$S2" ]; } \
  && ok "the same version with other content: exit 0, one stable note line, nothing on disk changed" || no "same version other content" "rc=$rc out=$out"
out="$(ens --activate)"; rc=$?; S2="$(snap)"
{ [ "$rc" = 0 ] && [ "$out" = "$NOTE" ] && [ "$S1" = "$S2" ]; } && ok "the same with --activate on an active release" || no "same version --activate" "rc=$rc out=$out"
out="$(ens --dry-run)"; { [ "$out" = "nothing to do; $NOTE" ] || [ "$out" = "$NOTE" ]; } && [ "$S1" = "$(snap)" ] && ok "--dry-run on it writes nothing and exits quietly" || no "same version dry-run" "$out"
OLDSHA="$(sed -n 's/^content_sha256=//p' "$V/releases/1.0.1-ensure/talos-kit/.talos-release")"
# current missing or dangling: it IS moved, so the change line is on stdout alone (the installer reads stdout) and the note goes to stderr
ensx(){ python3 "$PR" ensure --source "$SRC" --vendor "$V" "$@" 2>"$SB/err.txt"; }
rm "$V/current"; out="$(ensx)"; rc=$?; err="$(cat "$SB/err.txt")"
{ [ "$rc" = 0 ] && [ "$out" = "kit release 1.0.1-ensure activated" ] && [ "$err" = "$NOTE" ] && [ "$(target)" = releases/1.0.1-ensure ] && [ ! -w "$V/releases/1.0.1-ensure" ] && [ "$(nrel)" = 1 ] \
  && [ "$(sed -n 's/^content_sha256=//p' "$V/releases/1.0.1-ensure/talos-kit/.talos-release")" = "$OLDSHA" ] && [ "$(cat "$V/releases/1.0.1-ensure/talos-kit/hooks/a.py")" = 'print(2)' ]; } \
  && ok "the same version with other content and no current: the existing sealed release is activated (stdout says so, the note is on stderr), never rebuilt or overwritten" || no "same version, no current" "rc=$rc out=$out err=$err target=$(target)"
rm "$V/current"; ln -s releases/gone "$V/current"; out="$(ensx)"; rc=$?; err="$(cat "$SB/err.txt")"
{ [ "$rc" = 0 ] && [ "$(target)" = releases/1.0.1-ensure ] && [ "$out" = "kit release 1.0.1-ensure activated" ] && [ "$err" = "$NOTE" ]; } && ok "...and so is a dangling current" || no "same version, dangling" "rc=$rc out=$out err=$err"
out="$(ensx)"; err="$(cat "$SB/err.txt")"; { [ "$out" = "$NOTE" ] && [ -z "$err" ]; } && ok "current not touched: the note stays on stdout, stderr is empty" || no "note on stdout when current is untouched" "out=$out err=$err"
echo 'print(2)' > "$SRC/hooks/a.py"

# stale build folders (R1-6): one whose pid is gone is removed, one whose pid is alive is kept, and the no-op case touches neither
DEAD="$(python3 -c 'import subprocess; p = subprocess.Popen(["true"]); p.wait(); print(p.pid)')"
sleep 60 & LIVE=$!   # timing-ok: a live process to name in a folder; nothing waits for it, it is killed below
mkdir -p "$V/releases/.build-$DEAD/talos-kit" "$V/releases/.build-$LIVE/talos-kit"; echo x > "$V/releases/.build-$DEAD/talos-kit/f"; chmod -R a-w "$V/releases/.build-$DEAD"
out="$(ens)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$V/releases/.build-$DEAD" ] && [ -d "$V/releases/.build-$LIVE" ]; } \
  && ok "a stale .build-<pid> folder (pid gone) is removed, a live one is never touched" || no "stale build" "rc=$rc out=$out dead=$DEAD live=$LIVE: $(ls -A "$V/releases")"
kill "$LIVE" 2>/dev/null; wait "$LIVE" 2>/dev/null; rm -rf "$V/releases/.build-$LIVE"

# a second ensure that loses the rename race must succeed when the release is now there with the same content (R1-6)
cat > "$SB/race.py" <<'PY'
import importlib.util, os, shutil, sys
spec = importlib.util.spec_from_file_location("pr", sys.argv[1]); pr = importlib.util.module_from_spec(spec); spec.loader.exec_module(pr)
src, vendor = sys.argv[2], sys.argv[3]
real = os.rename
def racing(a, b, *x, **k):
    if os.path.basename(a).startswith(".build-") and not os.path.exists(b):
        shutil.copytree(a, b)            # the other ensure got there first, with the same bytes
        pr.make_read_only(b)
    return real(a, b, *x, **k)
os.rename = racing
print(pr.ensure(src, vendor))
left = [n for n in os.listdir(os.path.join(vendor, "releases")) if n.startswith(".build-")]
print("left=%s" % left)
PY
chmod -R u+w "$V"; rm -rf "$V"; out="$(python3 "$SB/race.py" "$PR" "$SRC" "$V" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [[ "$out" == "kit release 1.0.1-ensure built and activated"* ]] && [[ "$out" == *"left=[]" ]] && [ "$(target)" = releases/1.0.1-ensure ]; } \
  && ok "losing the rename race to a same-content release succeeds and leaves no build folder" || no "rename race" "rc=$rc out=$out"

# a run killed between rename and seal left the release writable: ensure seals it and still prints the no-op line
chmod u+w "$V/releases/1.0.1-ensure"; ens >/dev/null
[ ! -w "$V/releases/1.0.1-ensure" ] && ok "a release left writable by a killed run is sealed again" || no "reseal"

# every line ensure says is pinned, byte for byte (kit/install.sh and the Mac updater read them); a CHANGE is alone on stdout
ens1(){ python3 "$PR" ensure --source "$SRC" --vendor "$V" "$@" 2>"$SB/err"; }
chmod -R u+w "$V"; rm -rf "$V"; echo 2.0.0-pin > "$SRC/VERSION"
o1="$(ens1)"; o2="$(ens1)"
echo 2.0.1-pin > "$SRC/VERSION"; o3="$(ens1)"; e3="$(cat "$SB/err")"; o4="$(ens1)"; e4="$(cat "$SB/err")"; o5="$(ens1 --activate)"
rm "$V/current"; o6="$(ens1)"
echo 2.0.2-pin > "$SRC/VERSION"; ens1 >/dev/null; rm "$V/current"; o7="$(ens1)"
{ [ "$o1" = "kit release 2.0.0-pin built and activated" ] && [ "$o2" = "the sealed kit release is already active" ] && [ "$o3" = "kit release 2.0.1-pin built" ] \
  && [ "$e3" = "kit release 2.0.1-pin is built, current stays on 2.0.0-pin (an owner's rollback or an older release): pass --activate to move it" ] \
  && [ "$o4" = "kit release 2.0.1-pin is built, current stays on 2.0.0-pin (an owner's rollback or an older release): pass --activate to move it" ]; } \
  && ok "pinned lines: built and activated, already active, built (reason on stderr only), the rollback note" || no "pinned lines" "o1=$o1 o2=$o2 o3=$o3 e3=$e3 o4=$o4"
{ [ "$o5" = "kit release 2.0.1-pin activated" ] && [ "$o6" = "kit release 2.0.1-pin activated" ] && [ "$o7" = "kit release 2.0.2-pin activated" ]; } && ok "pinned line: activated" || no "activated line" "o5=$o5 o6=$o6 o7=$o7"
echo 1.0.1-ensure > "$SRC/VERSION"

# a rooted kit (the bridge's kitAnchor rule, shared through _rooted.py; the marker path is the kit tests' own hook): one note line, nothing written
chmod -R u+w "$V"; rm -rf "$V"; mkdir -p "$SB/etc-wsl"; : > "$SB/etc-wsl/marker"; chmod 755 "$SB/etc-wsl"; chmod 644 "$SB/etc-wsl/marker"
out="$(TALOS_KIT_TEST=1 TALOS_KIT_ROOTED_MARKER="$SB/etc-wsl/marker" python3 "$PR" ensure --source "$SRC" --vendor "$V" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$out" = "this install's kit is managed by the system; nothing to do" ] && [ ! -e "$V" ]; } && ok "a rooted kit: one note line, exit 0, nothing created" || no "rooted" "rc=$rc out=$out"
chmod 777 "$SB/etc-wsl"; out="$(TALOS_KIT_TEST=1 TALOS_KIT_ROOTED_MARKER="$SB/etc-wsl/marker" python3 "$PR" ensure --source "$SRC" --vendor "$V" 2>&1)"
{ [ "$out" = "this install's kit is managed by the system; nothing to do" ] && [ ! -e "$V" ]; } && ok "a /etc/talos-wsl that is there but not root's counts as rooted too (the bridge refuses, never uses the home kit)" || no "rooted bad folder" "$out"
out="$(TALOS_KIT_TEST=1 TALOS_KIT_ROOTED_MARKER="$SB/none/marker" python3 "$PR" ensure --source "$SRC" --vendor "$V" 2>&1)"
[ "$out" = "kit release 1.0.1-ensure built and activated" ] && ok "no marker folder at all: a home kit, built as usual" || no "home" "$out"

# relink (the updater puts `current` back where it was when the update is undone): onto a target, or away for "none"
chmod -R u+w "$V"; rm -rf "$V"; ens >/dev/null; mkdir -p "$V/releases/0.0.1-old"
python3 "$PR" relink --vendor "$V" --target releases/0.0.1-old; rc=$?
{ [ "$rc" = 0 ] && [ "$(target)" = releases/0.0.1-old ]; } && ok "relink: current goes back onto the given release" || no "relink target" "rc=$rc target=$(target)"
python3 "$PR" relink --vendor "$V" --target none; rc=$?
{ [ "$rc" = 0 ] && [ ! -L "$V/current" ] && [ ! -e "$V/current" ]; } && ok "relink none: the link is removed (there was none before)" || no "relink none" "rc=$rc"
python3 "$PR" relink --vendor "$V" --target none; [ "$?" = 0 ] && ok "relink none twice is fine" || no "relink none twice"

# vendor_default() resolution order (the bridge's worker-hook.ts kitVendor follows it: apps/bridge/test/supervisor/kit-vendor-parity.test.ts)
pv(){ env -u TALOS_KIT_HOME -u TALOS_VENDOR_DIR -u XDG_DATA_HOME "$@" python3 "$PR" paths | sed -n 's/^vendor=//p'; }
[ "$(pv HOME="$HOME")" = "$HOME/.local/share/talos/kit" ] && [ "$(pv HOME="$HOME" XDG_DATA_HOME="$SB/xdg")" = "$SB/xdg/talos/kit" ] \
  && [ "$(pv HOME="$HOME" TALOS_VENDOR_DIR="$SB/vd")" = "$SB/vd/kit" ] && [ "$(pv HOME="$HOME" TALOS_KIT_HOME="$SB/kh")" = "$SB/kh" ] \
  && ok "vendor default: kit home, else vendor dir/kit, else XDG data home or ~/.local/share + /talos/kit" || no "vendor default order"

echo "  plugin-ensure: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
