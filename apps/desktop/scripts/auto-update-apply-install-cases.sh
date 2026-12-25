#!/usr/bin/env bash
# The install cases of auto-update-apply-test.sh: --check-only and the health gate's rollback through the real install.sh. Not run alone: the test sources it,
# so it shares that file's stubs, trees (A, B), fresh/prepare/swap and ok/bad.
echo "the health gate's rollback through the REAL install.sh --rollback, with a hung new app"
RB="$T/rbdest"; mkdir -p "$RB"
bundle() {  # bundle <path> <version> <executable source>: a Talos-shaped bundle, signed ad hoc
  mkdir -p "$1/Contents/MacOS"; cp "$3" "$1/Contents/MacOS/Talos"
  /usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string app.talos.desktop" -c "Add :CFBundleExecutable string Talos" \
    -c "Add :CFBundlePackageType string APPL" -c "Add :CFBundleShortVersionString string $2" "$1/Contents/Info.plist" >/dev/null
  codesign -s - --force --deep "$1" 2>/dev/null
}
bundle "$RB/.Talos.app.previous" 1.0.0 /usr/bin/true
bundle "$RB/Talos.app" 2.0.0 /bin/bash
# the new app, hung: it ignores TERM
"$RB/Talos.app/Contents/MacOS/Talos" -c "trap '' TERM; while :; do sleep 1; done" </dev/null >/dev/null 2>&1 &
HUNG=$!
sleep 0.5
REL="$R" fresh; REL="$R" prepare; : > "$STUBLOG"
REL="$R" bash "$APPLY" --swap --checkout "$T/co" --commit "$R" --to main --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$RB" \
  --result "$T/result.json" --health-file "$HEALTH_OUT" --health-wait 1 --version 2.0.0 >"$T/out.log" 2>&1; rc=$?
ver() { /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$1/Contents/Info.plist" 2>/dev/null; }
if ! kill -0 "$HUNG" 2>/dev/null && [ "$(ver "$RB/Talos.app")" = 1.0.0 ] && [ "$(ver "$RB/.Talos.app.previous")" = 2.0.0 ] \
  && [ "$(res)" = '{"v":1,"ok":false,"step":"swap","why":"unhealthy","restored":true}' ] && head_is "$A" && grep -q "^open $RB/Talos.app$" "$STUBLOG"; then
  ok "a hung new app is stopped by its own path (TERM, then KILL), the real install.sh --rollback puts 1.0.0 back, and it is opened"
else bad "real rollback: exit $rc, hung alive: $(kill -0 "$HUNG" 2>/dev/null && echo yes || echo no), app $(ver "$RB/Talos.app"), kept $(ver "$RB/.Talos.app.previous"), result $(res), out: $(tail -5 "$T/out.log")"; fi
kill -KILL "$HUNG" 2>/dev/null; wait "$HUNG" 2>/dev/null

echo "install.sh --check-only (the real script)"
mkapp() {  # mkapp <dir>: a Talos-shaped bundle around an unsigned copy of /usr/bin/true
  mkdir -p "$1/Talos.app/Contents/MacOS"
  cp /usr/bin/true "$1/Talos.app/Contents/MacOS/Talos"; codesign --remove-signature "$1/Talos.app/Contents/MacOS/Talos" 2>/dev/null
  /usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string app.talos.desktop" -c "Add :CFBundleExecutable string Talos" \
    -c "Add :CFBundlePackageType string APPL" "$1/Talos.app/Contents/Info.plist" >/dev/null
}
check() { HOME="$HOME" PATH="$STUB:$PATH" bash "$INSTALL" --from-release "$1" --sha256 "$2" --team ABCDE12345 --check-only 2>&1; }
mkapp "$T/u"; (cd "$T/u" && ditto -c -k --keepParent Talos.app "$T/unsigned.zip")
mkapp "$T/h"; codesign -s - --force "$T/h/Talos.app" 2>/dev/null; (cd "$T/h" && ditto -c -k --keepParent Talos.app "$T/adhoc.zip")
sha() { shasum -a 256 "$1" | awk '{print $1}'; }
: > "$STUBLOG"
OUT="$(check "$T/unsigned.zip" "$(sha "$T/unsigned.zip")")"; rc=$?
[ "$rc" = 9 ] && case "$OUT" in *"signature does not check out"*) true ;; *) false ;; esac \
  && ok "an unsigned app: refused (exit 9)" || bad "unsigned: exit $rc: $OUT"
OUT="$(check "$T/adhoc.zip" "$(sha "$T/adhoc.zip")")"; rc=$?
[ "$rc" = 9 ] && case "$OUT" in *Gatekeeper*) true ;; *) false ;; esac && ok "an app signed ad hoc: refused by Gatekeeper (exit 9)" || bad "ad hoc: exit $rc: $OUT"
OUT="$(check "$T/adhoc.zip" "$PIN")"; rc=$?
[ "$rc" = 9 ] && case "$OUT" in *sha256*) true ;; *) false ;; esac && ok "a sha256 that is not the zip's: refused (exit 9)" || bad "sha mismatch: exit $rc: $OUT"
if [ ! -s "$STUBLOG" ] && [ ! -e "$HOME/Applications" ] && [ ! -e "$HOME/Library/Application Support/Talos/checkout" ] && [ ! -e "$HOME/Library/Application Support/app.talos.desktop/checkout" ]; then
  ok "--check-only never quits, opens, installs or records anything"
else bad "--check-only touched something: $(cat "$STUBLOG"); $(ls -A "$HOME")"; fi
OUT="$(HOME="$HOME" bash "$INSTALL" --check-only 2>&1)"; rc=$?
[ "$rc" = 64 ] && ok "--check-only without --from-release: exit 64" || bad "--check-only alone: exit $rc"
