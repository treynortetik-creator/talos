#!/usr/bin/env bash
# test-plugin-ensure.sh -- `plugin-release.py ensure`: builds and activates the sealed kit release only when it is needed.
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
rm "$V/current"; ln -s releases/gone "$V/current"
out="$(ens)"; rc=$?
{ [ "$rc" = 0 ] && [ "$out" = "kit release 1.0.0-ensure activated" ] && [ "$(target)" = releases/1.0.0-ensure ] && [ "$(nrel)" = 1 ]; } \
  && ok "dangling current: repaired without a second release" || no "dangling" "rc=$rc out=$out target=$(target)"

echo 'print(2)' > "$SRC/hooks/a.py"; echo 1.0.1-ensure > "$SRC/VERSION"
out="$(ens)"; rc=$?
{ [ "$rc" = 0 ] && [[ "$out" == *"kit release 1.0.1-ensure built"* ]] && [ "$(target)" = releases/1.0.0-ensure ] && [ "$(nrel)" = 2 ] && [[ "$out" == *"--activate"* ]]; } \
  && ok "a changed source builds the new release but leaves current on the older one (an owner's rollback survives), and says so" || no "rollback kept" "rc=$rc out=$out target=$(target)"
out="$(ens --activate)"; rc=$?
{ [ "$rc" = 0 ] && [ "$out" = "kit release 1.0.1-ensure activated" ] && [ "$(target)" = releases/1.0.1-ensure ]; } \
  && ok "--activate moves current to the new release" || no "--activate" "rc=$rc out=$out"
echo 'print(3)' > "$SRC/hooks/a.py"   # same VERSION, different content (kit/VERSION is rarely bumped): never an error, never touched (R1-1)
S1="$(snap)"; out="$(ens)"; rc=$?; S2="$(snap)"
{ [ "$rc" = 0 ] && [ "$S1" = "$S2" ]; } \
  && ok "same version, different content leaves the release intact" || no "changed sealed release" "$out"
echo 'print(2)' > "$SRC/hooks/a.py"
chmod u+w "$V/releases/1.0.1-ensure"; ens >/dev/null
[ ! -w "$V/releases/1.0.1-ensure" ] && ok "a release left writable by a killed run is sealed again" || no "reseal"

chmod -R u+w "$V"; rm -rf "$V"; mkdir -p "$SB/etc-wsl"; : > "$SB/etc-wsl/marker"; chmod 755 "$SB/etc-wsl"; chmod 644 "$SB/etc-wsl/marker"
out="$(TALOS_KIT_TEST=1 TALOS_KIT_ROOTED_MARKER="$SB/etc-wsl/marker" python3 "$PR" ensure --source "$SRC" --vendor "$V" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$out" = "this install's kit is managed by the system; nothing to do" ] && [ ! -e "$V" ]; } && ok "a rooted kit: one note line, exit 0, nothing created" || no "rooted" "rc=$rc out=$out"
chmod 777 "$SB/etc-wsl"; out="$(TALOS_KIT_TEST=1 TALOS_KIT_ROOTED_MARKER="$SB/etc-wsl/marker" python3 "$PR" ensure --source "$SRC" --vendor "$V" 2>&1)"
{ [ "$out" = "this install's kit is managed by the system; nothing to do" ] && [ ! -e "$V" ]; } && ok "a /etc/talos-wsl that is there but not root's counts as rooted too (the bridge refuses, never uses the home kit)" || no "rooted bad folder" "$out"
out="$(TALOS_KIT_TEST=1 TALOS_KIT_ROOTED_MARKER="$SB/none/marker" python3 "$PR" ensure --source "$SRC" --vendor "$V" 2>&1)"
[ "$out" = "kit release 1.0.1-ensure built and activated" ] && ok "no marker folder at all: a home kit, built as usual" || no "home" "$out"
echo "  plugin-ensure: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
