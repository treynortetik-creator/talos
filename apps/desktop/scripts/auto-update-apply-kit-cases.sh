#!/usr/bin/env bash
# The kit cases of auto-update-apply-test.sh (sealed kit release, kit_warning, python choice, `current` put back). Not run alone: the test
# sources it in the middle of the swap tests, so it shares that file's stubs, trees (A, B, K, K2), fresh/prepare/swap and ok/bad.
# a kit problem never blocks the update (a blocked updater can never deliver the fix): it is said in one line, written to the result as kit_warning, and the update goes on
fresh; prepare >/dev/null; : > "$STUBLOG"; ENSURE_RC=3 swap; rc=$?
[ "$rc" = 0 ] && head_is "$B" && [ "$(res)" = '{"v":1,"ok":true,"step":"swap","kit_warning":"the sealed kit release could not be made: stand-in ensure refused"}' ] && grep -q '^install B --from-release' "$STUBLOG" && grep -q "kit: the sealed kit release could not be made" "$T/out.log" \
  && ok "swap: a failing ensure is a kit_warning in the result and one line in the log; the app is still swapped, ok:true" || bad "failing ensure: exit $rc, result $(res), log: $(cat "$STUBLOG"), out: $(cat "$T/out.log")"
VENDOR="$HOME/.local/share/talos/kit"; rm -rf "$VENDOR"; fresh; REL="$K" prepare >/dev/null; : > "$STUBLOG"; REL="$K" swap; rc=$?
[ "$rc" = 0 ] && [ "$(readlink "$VENDOR/current")" = releases/9.9.9-kit ] && [ -f "$VENDOR/current/talos-kit/.talos-release" ] && [ ! -w "$VENDOR/releases/9.9.9-kit" ] && grep -q '^install .* --from-release' "$STUBLOG" && [ "$(res)" = '{"v":1,"ok":true,"step":"swap"}' ] \
  && ok "swap over a vendor with no current: ends with current pointing at a sealed release, then the app is installed" || bad "real ensure: exit $rc, current $(readlink "$VENDOR/current"), out: $(cat "$T/out.log")"
# the kit changed but kit/VERSION did not (the usual case): the sealed release stays as it is, the update is ok with a kit_warning
fresh; REL="$K2" prepare >/dev/null; : > "$STUBLOG"; REL="$K2" swap; rc=$?
[ "$rc" = 0 ] && [ "$(readlink "$VENDOR/current")" = releases/9.9.9-kit ] && [ "$(cat "$VENDOR/releases/9.9.9-kit/talos-kit/hooks/a.py")" = 'print(1)' ] && grep -q '^install .* --from-release' "$STUBLOG" \
  && [ "$(res)" = '{"v":1,"ok":true,"step":"swap","kit_warning":"kit release 9.9.9-kit is sealed with other content; bump kit/VERSION to ship the change"}' ] \
  && ok "swap with a changed kit and the same VERSION: ok:true with kit_warning, the sealed release untouched" || bad "same VERSION: exit $rc, result $(res), out: $(cat "$T/out.log")"
chmod -R u+w "$VENDOR" 2>/dev/null
# the same, but current was lost: ensure re-points it and says "activated" on stdout (the note goes to stderr); the kit_warning still carries the note
rm -f "$VENDOR/current"; fresh; REL="$K2" prepare >/dev/null; : > "$STUBLOG"; REL="$K2" swap; rc=$?
[ "$rc" = 0 ] && [ "$(readlink "$VENDOR/current")" = releases/9.9.9-kit ] \
  && [ "$(res)" = '{"v":1,"ok":true,"step":"swap","kit_warning":"kit release 9.9.9-kit is sealed with other content; bump kit/VERSION to ship the change"}' ] \
  && ok "swap with a changed kit, the same VERSION and no current: current re-pointed, kit_warning still carries the note" || bad "same VERSION, no current: exit $rc, result $(res), out: $(cat "$T/out.log")"
chmod -R u+w "$VENDOR" 2>/dev/null

# a warning with multibyte text past byte 300 still leaves a result that parses (R2-3): only printable ASCII is kept, then the cut
fresh; prepare >/dev/null; : > "$STUBLOG"; ENSURE_MSG="$(printf 'x%.0s' $(seq 1 254))$(printf '\xc3\xa9\xe2\x82\xac\xf0\x9f\x98\x80tail')" ENSURE_RC=3 swap; rc=$?
[ "$rc" = 0 ] && python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$T/result.json" \
  && ok "swap: a kit warning with multibyte text across byte 300 leaves result.json valid JSON" || bad "multibyte kit_warning: exit $rc, result $(res)"

# python for the kit step: the bridge's rules (worker-hook.ts appPython), then a python3 on PATH that is not Apple's stub
NOPY="$T/nopy"; mkdir -p "$NOPY"; cp "$STUB/osascript" "$STUB/open" "$STUB/pnpm" "$NOPY/"; ln -s "$(command -v git)" "$NOPY/git"
# no python3 on PATH and no system python3 (a copy whose KIT_SYSTEM_PYTHON line points nowhere); then the real script, where /usr/bin/python3 is the last choice
sed 's|^KIT_SYSTEM_PYTHON=.*|KIT_SYSTEM_PYTHON=/nonexistent/python3|' "$APPLY" > "$T/apply-nosys.sh"
grep -q '^KIT_SYSTEM_PYTHON=/nonexistent/python3$' "$T/apply-nosys.sh" || bad "the KIT_SYSTEM_PYTHON line of the script was not rewritten (the no-python test would use the real /usr/bin/python3)"
fresh; prepare >/dev/null; : > "$STUBLOG"; env -u TALOS_PYTHON PATH="$NOPY" /bin/bash "$T/apply-nosys.sh" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
[ "$rc" = 0 ] && [ "$(res)" = '{"v":1,"ok":true,"step":"swap","kit_warning":"no python3 for the kit release"}' ] && grep -q '^install B --from-release' "$STUBLOG" && ! grep -q '^kit-ensure' "$STUBLOG" \
  && ok "swap with no python3 at all: the kit step is skipped with kit_warning, the update goes on" || bad "no python: exit $rc, result $(res), out: $(cat "$T/out.log")"
REALPY="$(command -v python3)"
# nothing on PATH, so /usr/bin/python3 is the last choice, when it is a real interpreter (xcode-select answers; the file is never run to ask)
if /usr/bin/xcode-select -p >/dev/null 2>&1 && [ -x /usr/bin/python3 ]; then
  fresh; prepare >/dev/null; : > "$STUBLOG"; env -u TALOS_PYTHON DEVELOPER_DIR=/nonexistent PATH="$NOPY" /bin/bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
  [ "$rc" = 0 ] && grep -q '^kit-ensure ensure' "$STUBLOG" && [ "$(res)" = '{"v":1,"ok":true,"step":"swap"}' ] \
    && ok "swap with no python3 on PATH: /usr/bin/python3 (a real one) builds the release, DEVELOPER_DIR does not reach it" || bad "system python fallback: exit $rc, result $(res), log: $(cat "$STUBLOG"), out: $(cat "$T/out.log")"
else echo "  NOTE: no command line tools (xcode-select -p fails) or no /usr/bin/python3: the system python3 fallback case cannot run here and is NOT covered by this run"; fi
# the system python3 is refused when it is the stub: a copy whose system folders try a folder with an xcode-select that exits 1 first, and whose KIT_SYSTEM_PYTHON is a link to
# /usr/bin/python3 there (same file, as talos_is_shim compares). The caller's DEVELOPER_DIR is set too: it must not make the look say "tools installed".
if [ -x /usr/bin/python3 ]; then
  STUBSYS="$T/stubsys"; mkdir -p "$STUBSYS"; printf '#!/bin/sh\nexit 1\n' > "$STUBSYS/xcode-select"; chmod +x "$STUBSYS/xcode-select"; ln -sf /usr/bin/python3 "$STUBSYS/python3"
  tool_dirs_copy apply-nosys-stub "$(nospace "$STUBSYS") /usr/bin /bin /usr/sbin /sbin"
  sed -i.bak "s|^KIT_SYSTEM_PYTHON=.*|KIT_SYSTEM_PYTHON=$(nospace "$STUBSYS")/python3|" "$T/apply-nosys-stub.sh"
  NOPY2="$T/nopy2"; mkdir -p "$NOPY2"; cp -P "$NOPY"/* "$NOPY2/" 2>/dev/null; ln -sf "$(command -v readlink)" "$NOPY2/readlink"   # the link to /usr/bin/python3 is followed with readlink
  fresh; prepare >/dev/null; : > "$STUBLOG"; env -u TALOS_PYTHON DEVELOPER_DIR=/nonexistent PATH="$NOPY2" /bin/bash "$T/apply-nosys-stub.sh" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
  [ "$rc" = 0 ] && [ "$(res)" = '{"v":1,"ok":true,"step":"swap","kit_warning":"no python3 for the kit release"}' ] && ! grep -q '^kit-ensure' "$STUBLOG" \
    && ok "swap: /usr/bin/python3 that is the command line tools stub (xcode-select fails, DEVELOPER_DIR set by the caller) is never used" || bad "system stub: exit $rc, result $(res), log: $(cat "$STUBLOG")"
fi
PYSHIM="$T/pyshim"; PYREAL="$T/pyreal"; mkdir -p "$PYSHIM" "$PYREAL"
printf '#!/bin/sh\necho py-shim >> "$STUBLOG"\nexit 1\n' > "$PYSHIM/python3"; printf '#!/bin/sh\nexit 1\n' > "$PYSHIM/xcode-select"
# the real python3 as a link (a #! script is refused now, and nothing in $HOME): the outcome shows it was used (the kit-ensure stand-in ran, no stand-in logged)
ln -s "$(python3 -c 'import os,sys; print(os.path.realpath(sys.executable))')" "$PYREAL/python3"; chmod +x "$PYSHIM"/*
fresh; prepare >/dev/null; : > "$STUBLOG"; env -u TALOS_PYTHON PATH="$PYSHIM:$PYREAL:$PATH" TALOS_TEST_SHIM_PYTHON="$PYSHIM/python3" bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ! grep -q '^py-shim$' "$STUBLOG" && grep -q '^kit-ensure ensure' "$STUBLOG" && [ "$(res)" = '{"v":1,"ok":true,"step":"swap"}' ] \
  && ok "swap with Apple's stub first on PATH (no command line tools): it is passed over and the next python3 on PATH builds the release" || bad "stub then real: exit $rc, result $(res), log: $(cat "$STUBLOG")"
APPH="$T/apphome"; mkdir -p "$APPH/python/bin" "$T/elsewhere"
printf '#!/bin/sh\necho py-tp >> "$STUBLOG"\nexit 1\n' > "$APPH/python/bin/python3"; chmod +x "$APPH/python/bin/python3"
# a file with no "#!" line (so not a script as the bridge counts it) that the shell still runs: it only logs, so a test sees whether it was chosen
printf 'echo py-tp >> "$STUBLOG"\n' > "$T/elsewhere/python3"; chmod +x "$T/elsewhere/python3"
for case_ in script-in-app-home outside-app-home; do
  case "$case_" in script-in-app-home) TP="$APPH/python/bin/python3" ;; *) TP="$T/elsewhere/python3" ;; esac
  fresh; prepare >/dev/null; : > "$STUBLOG"; TALOS_PYTHON="$TP" TALOS_APP_HOME="$APPH" PATH="$PYREAL:$PATH" bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
  [ "$rc" = 0 ] && grep -q '^kit-ensure ensure' "$STUBLOG" && ! grep -q '^py-tp$' "$STUBLOG" && ok "swap: TALOS_PYTHON that fails the bridge's checks ($case_) is not used" || bad "TALOS_PYTHON $case_: exit $rc, log: $(cat "$STUBLOG")"
done
cp "$T/elsewhere/python3" "$APPH/python/bin/python3"   # the same file, now inside <TALOS_APP_HOME>/python: used
fresh; prepare >/dev/null; : > "$STUBLOG"; TALOS_PYTHON="$APPH/python/bin/python3" TALOS_APP_HOME="$APPH" PATH="$PYREAL:$PATH" bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q '^py-tp$' "$STUBLOG" && ! grep -q '^kit-ensure ensure' "$STUBLOG" \
  && ok "swap: a TALOS_PYTHON that passes the checks (a python3 that is no script, inside <TALOS_APP_HOME>/python) is the one used" || bad "TALOS_PYTHON accepted: exit $rc, log: $(cat "$STUBLOG"), out: $(cat "$T/out.log")"
# a PATH candidate gets the checks of TALOS_PYTHON (R2-1), and one whose real path is inside $HOME is passed over; a good one later on PATH is used
mkdir -p "$HOME/.local/bin" "$T/pyscript" "$T/pywide"
printf 'echo py-home >> "$STUBLOG"\n' > "$HOME/.local/bin/python3"
printf '#!/bin/sh\necho py-script >> "$STUBLOG"\nexit 1\n' > "$T/pyscript/python3"
printf 'echo py-wide >> "$STUBLOG"\n' > "$T/pywide/python3"; chmod 777 "$T/pywide"
chmod +x "$HOME/.local/bin/python3" "$T/pyscript/python3" "$T/pywide/python3"
for case_ in "$HOME/.local/bin:home" "$T/pyscript:script" "$T/pywide:world-writable-folder"; do
  fresh; prepare >/dev/null; : > "$STUBLOG"; env -u TALOS_PYTHON PATH="${case_%%:*}:$PYREAL:$PATH" bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
  [ "$rc" = 0 ] && ! grep -q '^py-' "$STUBLOG" && grep -q '^kit-ensure ensure' "$STUBLOG" && [ "$(res)" = '{"v":1,"ok":true,"step":"swap"}' ] \
    && ok "swap: a python3 on PATH that is ${case_##*:} is passed over, the good one later on PATH builds the release" || bad "PATH python3 ${case_##*:}: exit $rc, result $(res), log: $(cat "$STUBLOG")"
done
chmod 755 "$T/pywide"
# folders above a PATH python3: group-writable is fine only for the admin group (gid 80, by number) owned by this user or root (stock Homebrew: Cellar is user:admin 775);
# another group, or anyone able to write, is refused. The stand-in below is no script (no "#!") that logs, then runs the real python3, so the kit step really runs.
REALPYBIN="$(python3 -c 'import os,sys; print(os.path.realpath(sys.executable))')"
ADMIN_OK=0; case " $(id -G) " in *" 80 "*) ADMIN_OK=1 ;; esac
OTHERGID=""; for g in $(id -G); do [ "$g" != 80 ] && OTHERGID="$g" && break; done
if [ "$ADMIN_OK" = 0 ]; then echo "  NOTE: this account is not in the admin group (gid 80): the group-writable admin cases cannot run here and are NOT covered by this run"; fi
# mkpy <name> <marker> <dirmode> <dirgrp> <filemode> <filegrp>: $PYB/bin/python3 (a no-"#!" stand-in that logs <marker>, then runs the real python3) with the folders and the file at the
# given mode and group, and READ BACK: a volume mounted noowners (the CI's TMPDIR) takes chgrp and ignores it, which would make a refuse case pass for no reason. Tried under $T, then under
# a folder in /private/tmp ($PYXTRA, removed by the test's exit trap); returns 1 when neither keeps what was set (the caller says so and does not run the case).
pyst() { stat -f '%g %Lp' "$1" 2>/dev/null || stat -c '%g %a' "$1"; }
mkpy() {
  local name="$1" marker="$2" dm="$3" dg="$4" fm="$5" fg="$6" base
  for base in "$T" extra; do
    if [ "$base" = extra ]; then [ -n "$PYXTRA" ] || PYXTRA="$(mktemp -d /private/tmp/talos-au-pybrew-XXXXXX)" || return 1; base="$PYXTRA"; fi
    PYB="$base/$name"; rm -rf "$PYB"; mkdir -p "$PYB/bin"
    printf 'echo %s >> "$STUBLOG"\nexec "%s" "$@"\n' "$marker" "$REALPYBIN" > "$PYB/bin/python3"
    chgrp "$dg" "$PYB" "$PYB/bin" && chmod "$dm" "$PYB" "$PYB/bin" && chgrp "$fg" "$PYB/bin/python3" && chmod "$fm" "$PYB/bin/python3" || continue
    [ "$(pyst "$PYB")" = "$dg $dm" ] && [ "$(pyst "$PYB/bin")" = "$dg $dm" ] && [ "$(pyst "$PYB/bin/python3")" = "$fg $fm" ] && return 0
  done
  return 1
}
for case_ in admin-775:775:80:yes other-group-775:775:other:no admin-777:777:80:no admin-755:755:80:yes; do
  IFS=: read -r cname cmode cgrp cwant <<< "$case_"
  [ "$cgrp" = other ] && cgrp="$OTHERGID"
  if [ "$cgrp" = 80 ] && [ "$ADMIN_OK" = 0 ]; then continue; fi
  [ -n "$cgrp" ] || continue
  mkpy "pybrew-$cname" py-brew "$cmode" "$cgrp" 755 "$(id -g)" || { echo "  NOTE: PATH python3 folders $cname (mode $cmode, gid $cgrp): this machine's temp folders do not keep that group, so the case is NOT covered by this run"; continue; }
  fresh; prepare >/dev/null; : > "$STUBLOG"; env -u TALOS_PYTHON PATH="$PYB/bin:$PYSHIM:$PATH" TALOS_TEST_SHIM_PYTHON="$PYSHIM/python3" TALOS_TEST_SHIM_GIT="$PYSHIM/python3" bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
  chmod 755 "$PYB" "$PYB/bin"
  if [ "$cwant" = yes ]; then
    [ "$rc" = 0 ] && grep -q '^py-brew$' "$STUBLOG" && grep -q '^kit-ensure ensure' "$STUBLOG" && [ "$(res)" = '{"v":1,"ok":true,"step":"swap"}' ] \
      && ok "swap: a PATH python3 under folders $cname (mode $cmode, gid $cgrp) is used and the kit step runs" || bad "PATH python3 folders $cname: exit $rc, result $(res), log: $(cat "$STUBLOG")"
  else
    [ "$rc" = 0 ] && ! grep -q '^py-brew$' "$STUBLOG" \
      && ok "swap: a PATH python3 under folders $cname (mode $cmode, gid $cgrp) is passed over" || bad "PATH python3 folders $cname: exit $rc, result $(res), log: $(cat "$STUBLOG")"
  fi
done
# the python3 file itself: group- or world-writable is refused (no admin exception), under folders that are fine
for case_ in file-777:777:80 file-775-other-group:775:other; do
  IFS=: read -r cname cmode cgrp <<< "$case_"
  [ "$cgrp" = other ] && cgrp="$OTHERGID"; [ -n "$cgrp" ] || continue
  mkpy "pyfile-$cname" py-file 755 "$(id -g)" "$cmode" "$cgrp" || { echo "  NOTE: PATH python3 $cname (mode $cmode, gid $cgrp): this machine's temp folders do not keep that group, so the case is NOT covered by this run"; continue; }
  PYF="$PYB"
  fresh; prepare >/dev/null; : > "$STUBLOG"; env -u TALOS_PYTHON PATH="$PYF/bin:$PATH" bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" --result "$T/result.json" >"$T/out.log" 2>&1; rc=$?
  [ "$rc" = 0 ] && ! grep -q '^py-file$' "$STUBLOG" && ok "swap: a python3 file that is $cname (mode $cmode, gid $cgrp) is passed over" || bad "PATH python3 $cname: exit $rc, result $(res), log: $(cat "$STUBLOG")"
done
grep -q -- "-I -B" "$APPLY" && grep -F -q 'kit_py "$py" -I -B "$script" ensure' "$APPLY" && ok "the kit helper runs isolated: python3 -I -B" || bad "ensure is not run with -I -B"

# `current` goes back when the update fails after ensure moved it (an update that is rolled back must not leave the kit on the new release)
mkdir -p "$T/oldsrc/hooks"; echo 0.9.0-old > "$T/oldsrc/VERSION"; echo 'print(0)' > "$T/oldsrc/hooks/a.py"
kit_old() { chmod -R u+w "$VENDOR" 2>/dev/null; rm -rf "$VENDOR"; python3 "$HERE/../../kit/scripts/plugin-release.py" build --source "$T/oldsrc" --vendor "$VENDOR" --activate >/dev/null; }
kit_old; fresh; REL="$K" prepare >/dev/null; : > "$STUBLOG"; INSTALL_RC=9 REL="$K" swap; rc=$?
[ "$rc" = 21 ] && [ "$(readlink "$VENDOR/current")" = releases/0.9.0-old ] && [ -d "$VENDOR/releases/9.9.9-kit" ] && [ "$(res)" = '{"v":1,"ok":false,"step":"swap","why":"app_check","restored":true}' ] \
  && ok "install.sh failing after ensure moved current: current is back on the old release (the new one stays built)" || bad "fail_back kit link: exit $rc, current $(readlink "$VENDOR/current"), result $(res)"
chmod -R u+w "$VENDOR" 2>/dev/null; rm -rf "$VENDOR"; fresh; REL="$K" prepare >/dev/null; INSTALL_RC=9 REL="$K" swap; rc=$?
[ "$rc" = 21 ] && [ ! -e "$VENDOR/current" ] && [ ! -L "$VENDOR/current" ] && ok "...and with no current before, there is none after" || bad "fail_back none: exit $rc, current $(readlink "$VENDOR/current")"
kit_old; fresh; REL="$K" prepare >/dev/null; : > "$STUBLOG"; REL="$K" swap --health-file "$T/never-healthy.json" --health-wait 2; rc=$?
[ "$rc" = 22 ] && [ "$(readlink "$VENDOR/current")" = releases/0.9.0-old ] && ok "an update rolled back for no health report: current is back on the old release too" || bad "roll_back kit link: exit $rc, current $(readlink "$VENDOR/current"), result $(res)"
chmod -R u+w "$VENDOR" 2>/dev/null; rm -rf "$VENDOR"
. "$HERE/scripts/auto-update-apply-agent-cases.sh"   # every known agent folder follows the kit release
