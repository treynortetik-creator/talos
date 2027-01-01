#!/usr/bin/env bash
# Tests the prebuilt-app path: build-app.sh's refusal of a silent ad hoc build, and install.sh --from-release with local zips (a
# wrong sha256, an unsigned app, an app Gatekeeper does not accept as notarized, the wrong team, a changed signing identity).
# Every install runs with a temp HOME, a temp TMPDIR, a temp --dest and stub osascript/open/tmux/launchctl, as install-test.sh does.
# Usage: release-install-test.sh <path to a built Talos.app>
#
# install.sh calls codesign, spctl, shasum, ditto and curl by full path, so nothing on PATH can stand in for them. Gatekeeper's check
# is run for real (an ad hoc or Apple Development signed app is refused by the real spctl). To reach the checks after it, some cases
# run a COPY of install.sh (beside it, removed at the end) with one line changed, and say so in their name:
#   "past Gatekeeper"  the copy's SPCTL is a stub that answers as it does for a notarized Developer ID app;
#   "Apple Development as Developer ID"  also, the copy's requirement takes Apple Development's intermediate marker in place of
#                     Developer ID's two (no Developer ID identity exists on a test Mac); team, anchor and bundle id are unchanged;
#   "stub curl", "swapped during the wait"  as they say.
# Each copy is checked to differ from install.sh in exactly the line it means to change.
# The cases that need a signature through Apple's certificates run only when TALOS_TEST_APPLE_SIGN_ID names
# such an identity in this Mac's keychain ("Apple Development: ..." or "Developer ID Application: ..."), named explicitly by the person
# running it; ci.sh passes on only what is set. Without it they print a loud SKIPPED line. Nothing here or in ci.sh picks an identity.
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
BASE_APP="${1:?usage: release-install-test.sh <Talos.app>}"
INSTALL="$HERE/scripts/install.sh"
BUILD="$HERE/scripts/build-app.sh"
CLONE="$(cd "$HERE/../.." && pwd -P)"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
skip() { echo "  skip $1"; }
T="$(mktemp -d)"
# the copies of install.sh this run makes beside it (copy_with) carry this run's pid in their names
trap 'chmod -R u+w "$T" 2>/dev/null; rm -rf "$T"; rm -f "$HERE"/scripts/.install-under-test-*-$$.sh' EXIT
unset TALOS_APP_HOME TALOS_RELEASE_TEAM

STUB="$T/stub"; mkdir -p "$STUB"
for name in open tmux launchctl osascript; do printf '#!/bin/bash\necho "%s $*" >> "$STUBLOG"\n' "$name" > "$STUB/$name"; done
export STUBLOG="$T/stub.log"
: > "$STUBLOG"
# Gatekeeper's answer for a notarized Developer ID app (only in the copies that say "past Gatekeeper").
GK="$T/gk"; mkdir -p "$GK"
printf '#!/bin/bash\nfor a; do p="$a"; done\necho "$p: accepted" >&2\necho "source=Notarized Developer ID" >&2\nexit 0\n' > "$GK/spctl"
chmod +x "$STUB"/* "$GK/spctl"
# copy_with <name> <python replace pairs as old\x1fnew lines...>: a copy of install.sh beside it with each pair replaced exactly once.
copy_with() {
  local name="$1" out; shift
  out="$HERE/scripts/.install-under-test-$name-$$.sh"
  python3 - "$INSTALL" "$out" "$@" <<'PYC' || { echo "  FAIL could not make the $name copy of install.sh" >&2; exit 1; }
import sys
src, out, pairs = sys.argv[1], sys.argv[2], sys.argv[3:]
s = open(src).read()
for p in pairs:
    old, new = p.split("\x1f")
    if s.count(old) != 1: sys.exit("not exactly one: " + old)
    s = s.replace(old, new)
open(out, "w").write(s)
PYC
  printf '%s' "$out"
}
DEVID_MARKERS='certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13]'
APPLEDEV_MARKER='certificate 1[field.1.2.840.113635.100.6.2.1]'
INSTALL_GK="$(copy_with gk "SPCTL=/usr/sbin/spctl"$'\x1f'"SPCTL=$GK/spctl")"
INSTALL_DEV="$(copy_with dev "SPCTL=/usr/sbin/spctl"$'\x1f'"SPCTL=$GK/spctl" "$DEVID_MARKERS"$'\x1f'"$APPLEDEV_MARKER")"
[ "$(diff "$INSTALL" "$INSTALL_GK" | grep -c '^>')" = 1 ] && [ "$(diff "$INSTALL" "$INSTALL_DEV" | grep -c '^>')" = 2 ] \
  || { echo "  FAIL the test copies of install.sh change more than the lines they mean to" >&2; exit 1; }
FAKEHOME="$T/home"
mkdir -p "$FAKEHOME/.config/talos" "$T/tmp"
echo '{"keep":"me"}' > "$FAKEHOME/.config/talos/desktop.json"
run() { HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$STUB:$PATH" bash "$INSTALL" "$@"; }
run_gk() { HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$STUB:$PATH" bash "$INSTALL_GK" "$@"; }
run_dev() { HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$STUB:$PATH" bash "$INSTALL_DEV" "$@"; }
sha() { shasum -a 256 "$1" | awk '{print $1}'; }
snap() { find "$1" -mindepth 1 -exec stat -f '%N|%z|%m|%HT|%Y' {} + 2>/dev/null | LC_ALL=C sort | shasum | cut -d' ' -f1; }
no_temp_left() { [ -z "$(ls -A "$T/tmp")" ]; }
CHECKOUT_FILE="$FAKEHOME/Library/Application Support/app.talos.desktop/checkout"
OLD_CHECKOUT_FILE="$FAKEHOME/Library/Application Support/Talos/checkout"

# --- build-app.sh: no silent ad hoc ----------------------------------------------------------------------------------------------
# A stub swift logs and stops the build (exit 3), so each case shows whether the identity check let it reach the build at all.
echo "build-app.sh signing identity"
BS="$T/build-stub"; mkdir -p "$BS"
printf '#!/bin/bash\necho "swift $*" >> "%s/swift.log"\nexit 3\n' "$T" > "$BS/swift"
# the matching identity first, then a long list after it, as a keychain with many identities gives: a reader that stops at the
# first match must not turn "found" into "not found" (security dies of SIGPIPE writing the rest)
printf '#!/bin/bash\necho "  1) 0000000000000000000000000000000000000000 \\"talos-test-identity\\""\nfor i in $(seq 2 20000); do echo "  $i) 1111111111111111111111111111111111111111 \\"other identity $i\\""; done\necho "     20000 valid identities found"\n' > "$BS/security.one"
printf '#!/bin/bash\necho "     0 valid identities found"\n' > "$BS/security.none"
mkdir -p "$BS/one" "$BS/none"; cp "$BS/swift" "$BS/one/swift"; cp "$BS/swift" "$BS/none/swift"
cp "$BS/security.one" "$BS/one/security"; cp "$BS/security.none" "$BS/none/security"; chmod +x "$BS"/one/* "$BS"/none/*
build() {  # build <stub dir> <env...> -- <args...>
  local dir="$1"; shift
  local -a envs=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  shift
  : > "$T/swift.log"
  env -u TALOS_SIGN_ID -u TALOS_REQUIRE_SIGN_ID TALOS_IDENTITY_NAME=talos-test-identity PATH="$dir:$PATH" "${envs[@]+"${envs[@]}"}" \
    bash "$BUILD" --out "$T/build-out" "$@" 2>&1
}
OUT="$(build "$BS/none" --)"; rc=$?
if [ "$rc" = 65 ] && [ ! -e "$T/build-out/Talos.app" ]; then ok "no implicit signing identity"
else bad "no identity: exit $rc (want 65), swift ran: $(cat "$T/swift.log")"; fi
OUT="$(build "$BS/one" TALOS_REQUIRE_SIGN_ID=1 --)"; rc=$?
[ "$rc" = 65 ] && [ ! -s "$T/swift.log" ] && case "$OUT" in *TALOS_REQUIRE_SIGN_ID*) true ;; *) false ;; esac \
  && ok "TALOS_REQUIRE_SIGN_ID=1 refuses the local identity found in the keychain" || bad "TALOS_REQUIRE_SIGN_ID with a local identity: exit $rc: $OUT"
OUT="$(build "$BS/none" TALOS_SIGN_ID=- -- --hardened)"; rc=$?
[ "$rc" = 65 ] && [ ! -s "$T/swift.log" ] && ok "--hardened refuses ad hoc" || bad "--hardened with ad hoc: exit $rc: $OUT"
build "$BS/none" TALOS_SIGN_ID=- -- >/dev/null; rc=$?
[ "$rc" = 3 ] && grep -q '^swift build' "$T/swift.log" && ok "control: TALOS_SIGN_ID=- (ad hoc on purpose) goes on to the build" || bad "control: TALOS_SIGN_ID=- did not reach the build (exit $rc)"
build "$BS/one" --  >/dev/null; rc=$?
[ "$rc" = 3 ] && grep -q '^swift build' "$T/swift.log" && ok "control: the local identity, when present, goes on to the build" || bad "control: the local identity did not reach the build (exit $rc)"
# --- fixtures --------------------------------------------------------------------------------------------------------------------
# A folder whose name has a space and quotes: the local-path form must take it whole.
Z="$T/rel \"it's\" here"; mkdir -p "$Z"
mkzip() {  # mkzip <app> <zip>
  rm -f "$2"; ditto -c -k --keepParent "$1" "$2"
}
ADHOC="$T/fx/adhoc/Talos.app"; mkdir -p "$(dirname "$ADHOC")"; ditto "$BASE_APP" "$ADHOC"
printf 'APPL????' > "$ADHOC/Contents/PkgInfo"   # the one file a signature leaves out: a change in it is seen by the comparison of contents alone
codesign --force -s - "$ADHOC" 2>/dev/null
UNSIGNED="$T/fx/unsigned/Talos.app"; mkdir -p "$(dirname "$UNSIGNED")"; ditto "$BASE_APP" "$UNSIGNED"; codesign --remove-signature "$UNSIGNED"
mkzip "$ADHOC" "$Z/adhoc.zip"; mkzip "$UNSIGNED" "$Z/unsigned.zip"
mkdir -p "$T/fx/two"; ditto "$ADHOC" "$T/fx/two/Talos.app"; echo extra > "$T/fx/two/README.txt"
(cd "$T/fx/two" && ditto -c -k . "$Z/two.zip")
TEAM_X="ZZZZZZZZZ9"

echo "install.sh --from-release: arguments (exit 64, nothing installed)"
args_refused() {  # args_refused <label> <args...>
  local label="$1" rc; shift
  run "$@" --dest "$T/d-args" --no-open --no-quit --no-relay-wait >/dev/null 2>&1; rc=$?
  [ "$rc" = 64 ] && [ ! -e "$T/d-args/Talos.app" ] && ok "$label" || bad "$label: exit $rc"
}
GOOD_SHA="$(sha "$Z/adhoc.zip")"
args_refused "no --sha256" --from-release "$Z/adhoc.zip" --team "$TEAM_X"
args_refused "no --team" --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA"
args_refused "an http:// URL" --from-release "http://example.invalid/Talos.zip" --sha256 "$GOOD_SHA" --team "$TEAM_X"

echo "install.sh --from-release: checks (exit 9, a reason, nothing installed, no temp folder left)"
refused() {  # refused <label> <runner> <words> <args...>
  local label="$1" runner="$2" words="$3" d="$T/d-$RANDOM" out rc; shift 3
  out="$("$runner" "$@" --dest "$d" --no-open --no-quit --no-relay-wait 2>&1)"; rc=$?
  if [ "$rc" = 9 ] && [ ! -e "$d/Talos.app" ] && [ ! -e "$CHECKOUT_FILE" ] && no_temp_left; then
    case "$out" in *"$words"*) ok "$label" ;; *) bad "$label: refused, but not with \"$words\": $out" ;; esac
  else bad "$label: exit $rc (want 9), installed: $([ -e "$d/Talos.app" ] && echo yes || echo no), temp: $(ls -A "$T/tmp" | tr '\n' ' ')"; fi
}
refused "a wrong sha256 is refused before the zip is opened" run "sha256 is not the one given" \
  --from-release "$Z/adhoc.zip" --sha256 "$(printf '%064d' 0)" --team "$TEAM_X"
refused "a zip with something beside Talos.app" run "Talos.app alone" --from-release "$Z/two.zip" --sha256 "$(sha "$Z/two.zip")" --team "$TEAM_X"
refused "an unsigned app" run "signature does not check out" --from-release "$Z/unsigned.zip" --sha256 "$(sha "$Z/unsigned.zip")" --team "$TEAM_X"
refused "an ad hoc app is refused by the real Gatekeeper check (not notarized)" run "not notarized" \
  --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --team "$TEAM_X"
refused "past Gatekeeper (stub): an ad hoc app is still refused, it is not signed through Apple's certificates" run_gk "not signed with a Developer ID of team" \
  --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --team "$TEAM_X"
# The download path, with a stub curl that serves the zip: https is required for the URL and every redirect, and the downloaded
# file goes through the same checks (here the real Gatekeeper refuses it).
CS="$T/curl"; mkdir -p "$CS"
cat > "$CS/curl" <<'S'
#!/bin/bash
echo "curl $*" >> "$CURL_LOG"
while [ $# -gt 0 ]; do [ "$1" = -o ] && { cp "$CURL_SERVES" "$2"; exit 0; }; shift; done
exit 22
S
chmod +x "$CS/curl"
INSTALL_CURL="$(copy_with curl "CURL=/usr/bin/curl"$'\x1f'"CURL=$CS/curl")"
curl_run() { CURL_LOG="$T/curl.log" CURL_SERVES="$Z/adhoc.zip" HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$STUB:$PATH" bash "$INSTALL_CURL" "$@"; }
# A curl (or spctl, codesign, shasum, ditto) first on PATH is never used: install.sh calls each by full path.
PATHCURL="$T/pathcurl"; mkdir -p "$PATHCURL"
for n in curl spctl codesign shasum ditto; do printf '#!/bin/bash\necho "%s $*" >> "%s/path-tools.log"\nexit 0\n' "$n" "$T" > "$PATHCURL/$n"; chmod +x "$PATHCURL/$n"; done
HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$PATHCURL:$STUB:$PATH" bash "$INSTALL" --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --team "$TEAM_X" \
  --dest "$T/d-path" --no-open --no-quit --no-relay-wait >/dev/null 2>&1; rc=$?
[ "$rc" = 9 ] && [ ! -s "$T/path-tools.log" ] && ok "tools earlier on PATH are never asked (codesign, spctl, shasum, ditto, curl by full path)" \
  || bad "a PATH tool was used, or the ad hoc app got past: exit $rc, $(cat "$T/path-tools.log" 2>/dev/null)"
refused "a download goes through the same checks" curl_run "not notarized" \
  --from-release "https://example.invalid/Talos.zip" --sha256 "$GOOD_SHA" --team "$TEAM_X"
grep -q -- "--proto =https --proto-redir =https" "$T/curl.log" && grep -q -- "--max-filesize" "$T/curl.log" && grep -q -- "--max-time" "$T/curl.log" \
  && ok "the download is https only, redirects included, with a size cap and a time limit" || bad "curl was called as: $(cat "$T/curl.log")"
[ ! -s "$STUBLOG" ] && ok "no refused run called tmux, launchctl, osascript or open" || bad "a refused run called: $(tr '\n' ';' < "$STUBLOG")"

# --- the download flag (com.apple.quarantine) ----------------------------------------------------------------------------------
# A browser marks the zip it saves; ditto carries the mark onto every file it unpacks, and macOS then asks "downloaded from the
# Internet... Open?" and runs the app from a temporary copy (App Translocation), where the updater cannot swap it. install.sh removes
# the mark from the installed copy only after every one of its checks passed, and nowhere else.
# "past every Apple check": a copy whose SPCTL is the Gatekeeper stub above and whose CODESIGN is a wrapper that runs the REAL
# codesign for everything but Apple's certificate chain: a -R requirement is taken as met when the real signature verifies (an
# unsigned or changed app still fails), and -d -r- names a Developer ID requirement for the team. No Developer ID exists on a test Mac.
echo "install.sh --from-release: the download flag"
QFLAG="0083;6550a000;Safari;5E3D2C1B-0A9F-4E8D-B7C6-A5F4E3D2C1B0"
quarantined() { [ -n "$(find "$1" -xattrname com.apple.quarantine -print -quit 2>/dev/null)" ]; }
CW="$T/cw"; mkdir -p "$CW"
cat > "$CW/codesign" <<'S'
#!/bin/bash
args=() skip=0 show_req=0
[ -z "${CS_LOG:-}" ] || echo "$*" >> "$CS_LOG"
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in -R) skip=1 ;; -r-) show_req=1; args+=("$a") ;; *) args+=("$a") ;; esac
done
if [ "$show_req" = 1 ]; then
  /usr/bin/codesign "${args[@]}" >/dev/null 2>&1 || exit $?
  echo "designated => anchor apple generic and identifier \"app.talos.desktop\" and certificate leaf[subject.OU] = \"ZZZZZZZZZ9\""
  exit 0
fi
exec /usr/bin/codesign "${args[@]}"
S
chmod +x "$CW/codesign"
INSTALL_PASS="$(copy_with pass "SPCTL=/usr/sbin/spctl"$'\x1f'"SPCTL=$GK/spctl" "CODESIGN=/usr/bin/codesign"$'\x1f'"CODESIGN=$CW/codesign")"
[ "$(diff "$INSTALL" "$INSTALL_PASS" | grep -c '^>')" = 1 ] || { echo "  FAIL the past-every-check copy changes more than its line" >&2; exit 1; }
# the same, but Gatekeeper refuses the staged copy: the late checks inside the lock, after the first ones passed, fail
GKL="$T/gklate"; mkdir -p "$GKL"
printf '#!/bin/bash\nfor a; do p="$a"; done\ncase "$p" in *.Talos.app.new) echo "$p: rejected" >&2; exit 3 ;; esac\necho "$p: accepted" >&2\necho "source=Notarized Developer ID" >&2\n' > "$GKL/spctl"
chmod +x "$GKL/spctl"
INSTALL_PASS_LATE="$(copy_with passlate "SPCTL=/usr/sbin/spctl"$'\x1f'"SPCTL=$GKL/spctl" "CODESIGN=/usr/bin/codesign"$'\x1f'"CODESIGN=$CW/codesign")"
NONODE="$STUB:/usr/bin:/bin:/usr/sbin:/sbin"
pass_run() { HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$STUB:$PATH" bash "$INSTALL_PASS" "$@"; }
QZ="$T/Downloads"; mkdir -p "$QZ"
cp "$Z/adhoc.zip" "$QZ/Talos.zip"; xattr -w com.apple.quarantine "$QFLAG" "$QZ/Talos.zip"
QSHA="$(sha "$QZ/Talos.zip")"
QREL=(--from-release "$QZ/Talos.zip" --sha256 "$QSHA" --team "$TEAM_X")
QADHOC="$T/fx/qadhoc/Talos.app"; mkdir -p "$(dirname "$QADHOC")"; ditto "$ADHOC" "$QADHOC"; xattr -w com.apple.quarantine "$QFLAG" "$QADHOC"
quarantined "$QZ/Talos.zip" && quarantined "$QADHOC" || bad "the fixtures do not carry the download flag"

# The updater reads a release's source pin from the plist this hands out: the checked app's own, and none from a zip that fails.
INFO="$T/info.plist" STAGE="$T/dq-none/.Talos.app.stage"
stage_app() {  # stage_app <dest>: the checked app waits beside Talos, as the updater has it; prints its seal
  mkdir -p -m 700 "$1/.Talos.app.stage"
  pass_run --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --team "$TEAM_X" --dest "$1" --check-only --stage-app --print-info "$INFO" | sed -n 's/^app-seal //p'
}
seal="$(stage_app "$T/dq-none")"; rc=$?
inode="$(stat -f %i "$STAGE/incoming")"
[ "$rc" = 0 ] && [ ${#seal} = 64 ] && cmp -s "$INFO" "$QADHOC/Contents/Info.plist" && [ ! -e "$T/dq-none/Talos.app" ] \
  && ok "--check-only --print-info: the checked app's Info.plist, and nothing installed" || bad "print-info: exit $rc"
rm -f "$INFO"; pass_run --from-release "$QZ/Talos.zip" --sha256 "$(printf '0%.0s' $(seq 64))" --team "$TEAM_X" --dest "$T/dq-info" --check-only --print-info "$INFO" >/dev/null 2>&1; rc=$?
[ "$rc" != 0 ] && [ ! -e "$INFO" ] && ok "--print-info writes nothing for a zip that is not the one named" || bad "print-info of a wrong zip: exit $rc"

# A file the app ships read-only (the guard hooks are 0444) carrying its own download flag: the flag comes off it too,
# its mode comes back, the copy still verifies, and no warning is printed (Cyclops's clean-Mac run, 2026-11-15).
if PATH="$NONODE" command -v node >/dev/null; then skip "read-only file case: a node is in /usr/bin"
else
  RO="$T/fx/ro/Talos.app"; mkdir -p "$(dirname "$RO")"; ditto "$ADHOC" "$RO"
  mkdir -p "$RO/Contents/Resources/ro-test"; echo "# guard" > "$RO/Contents/Resources/ro-test/hook.py"; chmod 0444 "$RO/Contents/Resources/ro-test/hook.py"
  codesign --force -s - "$RO" 2>/dev/null
  xattr -w com.apple.quarantine "$QFLAG" "$RO/Contents/Resources/ro-test/hook.py"
  mkzip "$RO" "$QZ/ro.zip"; xattr -w com.apple.quarantine "$QFLAG" "$QZ/ro.zip"
  D="$T/dq-ro"
  OUT="$(HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$NONODE" bash "$INSTALL_PASS" --from-release "$QZ/ro.zip" --sha256 "$(sha "$QZ/ro.zip")" --team "$TEAM_X" --dest "$D" --no-open --no-quit 2>&1)"; rc=$?
  H="$D/Talos.app/Contents/Resources/ro-test/hook.py"
  if [ "$rc" = 0 ] && [ -f "$H" ] && ! quarantined "$D/Talos.app" && [ "$(stat -f %Lp "$H")" = 444 ] && codesign --verify --strict --deep "$D/Talos.app" 2>/dev/null; then
    ok "checked release installs on a clean Mac with the read-only hook intact"
  else bad "read-only file: exit $rc, flag: $(quarantined "$D/Talos.app" && echo kept || echo gone), mode: $(stat -f %Lp "$H" 2>/dev/null): $OUT"; fi
fi

# A zip without the flag (the updater's own download): the copy in place is checked once, not again for a flag that is not there.
D="$T/dq-none"
OUT="$(CS_LOG="$T/cs.log" pass_run --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --app-seal "$seal" --team "$TEAM_X" --dest "$D" --no-open --no-quit --no-relay-wait 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(stat -f %i "$D/Talos.app")" = "$inode" ] && grep -q -- "--verify --strict --deep $STAGE/incoming" "$T/cs.log" \
  && ! quarantined "$D/Talos.app" && [ "$(grep -c -- "^--verify --strict .*/dq-none/Talos.app\$" "$T/cs.log")" = 1 ] \
  && ok "a release without the download flag: its signature is checked once in place" || bad "no flag: exit $rc, checks: $(cat "$T/cs.log"): $OUT"
rm -f "$CHECKOUT_FILE"

# --checked-sha256: the unpacked copy's round of checks is left out for exactly this zip, the staged copy's round never.
rounds() { grep -c -- "^--verify --strict --deep .*$1\$" "$T/cs.log"; }
for given in "$GOOD_SHA" "$(printf '%064d' 1)"; do
  D="$T/dq-checked"; rm -rf "$D"; rm -f "$T/cs.log"; want=1; [ "$given" != "$GOOD_SHA" ] || want=0
  # Even a change outside the code signature must take the full path: a mode, then one byte with the file's old time put back.
  ready="$D/.Talos.app.stage/incoming"
  if [ "$given" = "$GOOD_SHA" ]; then
    mkdir -p -m 700 "$D/.Talos.app.stage"
    mv "$T/dq-none/Talos.app" "$ready"
    mode=700; [ "$(stat -f %Lp "$ready")" != 700 ] || mode=755
    chmod "$mode" "$ready"
  else
    seal="$(stage_app "$D")"; pkg="$ready/Contents/PkgInfo"
    touch -r "$pkg" "$T/when"; printf X | dd of="$pkg" conv=notrunc 2>/dev/null; touch -r "$T/when" "$pkg"
    [ ${#seal} = 64 ] && [ "$(cat "$pkg")" = 'XPPL????' ] && codesign --verify --strict --deep "$ready" 2>/dev/null || bad "the fixture is not a staged app with one changed byte and a good signature"
  fi
  OUT="$(CS_LOG="$T/cs.log" pass_run --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --checked-sha256 "$given" --app-seal "$seal" --team "$TEAM_X" --dest "$D" --no-open --no-quit --no-relay-wait 2>&1)"; rc=$?
  [ "$rc" = 0 ] && [ "$(rounds /x/Talos.app)" = "$want" ] && [ "$(rounds /.Talos.app.new)" = 1 ] && [ ! -e "$ready" ] \
    && case "$OUT" in *"could not reuse the staged app"*) true ;; *) false ;; esac && cmp -s "$D/Talos.app/Contents/PkgInfo" "$ADHOC/Contents/PkgInfo" \
    && ok "--checked-sha256 (first round made: $want), the waiting copy was changed: unpacked again from the zip, and what is moved in passes every check" || bad "--checked-sha256: exit $rc, $(cat "$T/cs.log"): $OUT"
done
rm -f "$CHECKOUT_FILE" "$OLD_CHECKOUT_FILE"
refused "--checked-sha256 with a zip that is another one: the sha256 still decides" pass_run "sha256 is not the one given" \
  --from-release "$Z/unsigned.zip" --sha256 "$GOOD_SHA" --checked-sha256 "$GOOD_SHA" --team "$TEAM_X"
refused "--checked-sha256 with an app that would not pass: the real checks refuse it on the staged copy" run "not notarized" \
  --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --checked-sha256 "$GOOD_SHA" --team "$TEAM_X"
args_refused "--checked-sha256 with --check-only" --from-release "$Z/adhoc.zip" --sha256 "$GOOD_SHA" --checked-sha256 "$GOOD_SHA" --team "$TEAM_X" --check-only

# A local build (--app: no --sha256, no --team): the flag stays.
D="$T/dq-app"
OUT="$(run --app "$QADHOC" --dest "$D" --no-open --no-quit --no-relay-wait 2>&1)"; rc=$?
[ "$rc" = 0 ] && quarantined "$D/Talos.app" \
  && ok "--app install (no --sha256, no --team): the download flag stays" || bad "--app: exit $rc, flag: $(quarantined "$D/Talos.app" && echo kept || echo gone): $OUT"

# A check that fails late (the staged copy, inside the lock, after the first checks passed) over a quarantined Talos already
# installed: nothing is installed and the copy that was there keeps its flag.
before="$(snap "$D")"
OUT="$(HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$STUB:$PATH" bash "$INSTALL_PASS_LATE" "${QREL[@]}" --dest "$D" --no-open --no-quit --no-relay-wait 2>&1)"; rc=$?
[ "$rc" = 9 ] && quarantined "$D/Talos.app" && [ "$(snap "$D")" = "$before" ] \
  && ok "a check failing late: refused (9), nothing changed, the installed copy keeps its flag" || bad "late failure: exit $rc, flag: $(quarantined "$D/Talos.app" && echo kept || echo gone): $OUT"
rm -f "$CHECKOUT_FILE"

# --- through Apple's certificates --------------------------------------------------------------------------------------------------
SIGN_ID="${TALOS_TEST_APPLE_SIGN_ID:-}"
echo "install.sh --from-release: signed through Apple's certificates"
if [ -z "$SIGN_ID" ]; then
  echo "  !!!! SKIPPED: security cases (Developer ID requirement, team pin, a good install, the recorded clone, the identity" >&2
  echo "  !!!! refusal forward and back, the check after the wait): set TALOS_TEST_APPLE_SIGN_ID to an Apple Development or Developer ID identity" >&2
elif ! case "$(security find-identity -v -p codesigning 2>/dev/null || true)" in *"\"$SIGN_ID\""*) true ;; *) false ;; esac; then
  bad "TALOS_TEST_APPLE_SIGN_ID names no valid codesigning identity on this Mac"
else
  SIGNED="$T/fx/signed/Talos.app"; mkdir -p "$(dirname "$SIGNED")"; ditto "$BASE_APP" "$SIGNED"
  # what a prebuilt app is (release-app.sh builds with --no-checkout-stamp): no clone path in Info.plist, whatever the base carries
  /usr/libexec/PlistBuddy -c "Delete :TalosCheckout" "$SIGNED/Contents/Info.plist" 2>/dev/null
  /usr/libexec/PlistBuddy -c "Print :TalosCheckout" "$SIGNED/Contents/Info.plist" >/dev/null 2>&1 && bad "the fixture still carries TalosCheckout"
  codesign --force --options runtime --timestamp=none -s "$SIGN_ID" "$SIGNED" 2>/dev/null || bad "could not sign the fixture"
  TEAM="$(codesign -dv "$SIGNED" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  [[ "$TEAM" =~ ^[A-Z0-9]{10}$ ]] || bad "the fixture's signature carries no team id"
  mkzip "$SIGNED" "$Z/signed.zip"; SSHA="$(sha "$Z/signed.zip")"
  REL=(--from-release "$Z/signed.zip" --sha256 "$SSHA" --team "$TEAM")
  refused "an app signed through Apple but not notarized is refused by the real Gatekeeper check" run "not notarized" "${REL[@]}"
  case "$SIGN_ID" in
    "Developer ID Application: "*) skip "the identity is a Developer ID: the not-Developer-ID case needs another kind" ;;
    *) refused "past Gatekeeper (stub): the right team but not a Developer ID certificate is refused (the real requirement)" run_gk "not signed with a Developer ID" "${REL[@]}" ;;
  esac
  refused "Apple Development as Developer ID, past Gatekeeper: another team is refused" run_dev "Developer ID of team $TEAM_X" \
    --from-release "$Z/signed.zip" --sha256 "$SSHA" --team "$TEAM_X"

  D="$T/dest-signed"
  OUT="$(run_dev "${REL[@]}" --dest "$D" --no-open --no-quit --no-relay-wait 2>&1)"; rc=$?
  if [ "$rc" = 0 ] && codesign --verify --strict --deep "$D/Talos.app" 2>/dev/null && no_temp_left; then
    ok "Apple Development as Developer ID, past Gatekeeper: the right team installs, the copy verifies, the temp folder is gone"
  else bad "the right team: exit $rc: $OUT"; fi
  [ "$(cat "$CHECKOUT_FILE" 2>/dev/null)" = "$CLONE" ] && ok "the clone it was run from is recorded for the app (Application Support/app.talos.desktop/checkout)" \
    || bad "the recorded clone is '$(cat "$CHECKOUT_FILE" 2>/dev/null)', wanted '$CLONE'"
  [ "$(cat "$OLD_CHECKOUT_FILE" 2>/dev/null)" = "$CLONE" ] && ok "and in the old Application Support/Talos folder, for an older app" \
    || bad "the old record is '$(cat "$OLD_CHECKOUT_FILE" 2>/dev/null)', wanted '$CLONE'"
  # Swapped during the relay wait: the app in the private folder is replaced by an ad hoc one between the first checks and the
  # copy. The checks run again on the staged copy, so it is refused and nothing changes.
  INSTALL_SWAP="$(copy_with swap '  "$DITTO" "$APP" "$NEW"'$'\x1f''  codesign --force -s - "$APP" 2>/dev/null; "$DITTO" "$APP" "$NEW"' \
    "SPCTL=/usr/sbin/spctl"$'\x1f'"SPCTL=$GK/spctl" "$DEVID_MARKERS"$'\x1f'"$APPLEDEV_MARKER")"
  D3="$T/dest-swap"
  OUT="$(HOME="$FAKEHOME" TMPDIR="$T/tmp" PATH="$STUB:$PATH" bash "$INSTALL_SWAP" "${REL[@]}" --dest "$D3" --no-open --no-quit --no-relay-wait 2>&1)"; rc=$?
  [ "$rc" = 9 ] && [ ! -e "$D3/Talos.app" ] && [ ! -e "$D3/.Talos.app.new" ] && no_temp_left \
    && ok "swapped during the wait: the staged copy is checked again and refused, nothing installed" || bad "swap after the checks: exit $rc: $OUT"

  # The installed Talos is signed with another designated requirement (as a local build signed by "Talos Local Signing" is):
  # a release with its own requirement is refused without --new-identity, and nothing changes.
  codesign --force -s "$SIGN_ID" --timestamp=none \
    --requirements "=designated => identifier \"app.talos.desktop\" and anchor apple generic and certificate leaf[subject.OU] = \"$TEAM\"" \
    "$D/Talos.app" 2>/dev/null || bad "could not re-sign the installed copy"
  requirement() { codesign -d -r- "$1" 2>&1 | grep designated; }
  original="$(requirement "$D/Talos.app")" || exit 1
  expected="$(requirement "$SIGNED")" || exit 1
  [ "$original" != "$expected" ] || { bad "identical signing requirements"; exit 1; }
  before="$(snap "$D")"
  run_dev "${REL[@]}" --dest "$D" --no-open --no-quit --no-relay-wait >/dev/null 2>&1; rc=$?
  [ "$rc" = 10 ] && [ "$(snap "$D")" = "$before" ] || bad "release replaced another identity"
  run --app "$ADHOC" --dest "$D" --no-open --no-quit --no-relay-wait >/dev/null 2>&1; rc=$?
  [ "$rc" = 10 ] && [ "$(snap "$D")" = "$before" ] || bad "local build replaced another identity"
  run_dev "${REL[@]}" --dest "$D" --no-open --no-quit --no-relay-wait --new-identity >/dev/null 2>&1 &&
    [ "$(requirement "$D/Talos.app")" = "$expected" ] || bad "approved identity change failed"

  before="$(snap "$D")"
  run --rollback --dest "$D" --no-open --no-quit >/dev/null 2>&1; rc=$?
  [ "$rc" = 10 ] && [ "$(snap "$D")" = "$before" ] || bad "rollback changed identity without consent"
  run --rollback --dest "$D" --no-open --no-quit --new-identity >/dev/null 2>&1 &&
    [ "$(requirement "$D/Talos.app")" = "$original" ] || bad "rollback did not restore the original signer"

  # Control: over an ad hoc Talos (its requirement changes with every build) a new identity installs without the flag.
  D2="$T/dest-adhoc"; run --app "$ADHOC" --dest "$D2" --no-open --no-quit --no-relay-wait >/dev/null 2>&1
  run_dev "${REL[@]}" --dest "$D2" --no-open --no-quit --no-relay-wait >/dev/null 2>&1; rc=$?
  [ "$rc" = 0 ] && ok "control: replacing an ad hoc Talos needs no --new-identity" || bad "control: over ad hoc: exit $rc"
fi
[ "$(cat "$FAKEHOME/.config/talos/desktop.json")" = '{"keep":"me"}' ] && ok "the existing configuration was left alone" || bad "desktop.json changed"

[ ! -e "$FAKEHOME/Applications" ] && ok "the default destination was never used" || bad "something was installed into HOME/Applications"
exit $fail
