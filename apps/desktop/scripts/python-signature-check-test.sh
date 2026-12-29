#!/usr/bin/env bash
# Tests python-signature-check.sh on a small app made here, signed ad hoc: it passes only when every program under
# Contents/Resources/python has its own signature with the hardened runtime and no entitlements. An unsigned one, one without the
# runtime, one with entitlements and (with --timestamped) one without a timestamp must each be refused, although codesign
# --verify --deep --strict on the app accepts the first of them.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CHECK="$HERE/python-signature-check.sh"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/talos-pysign-test-XXXXXX")"; trap 'rm -rf "$T"' EXIT
printf 'int main(void) { return 0; }\n' > "$T/p.c"
cc -arch arm64 -arch x86_64 -o "$T/prog" "$T/p.c" 2>/dev/null || { echo "python-signature-check-test: this Mac cannot compile both slices" >&2; exit 2; }
APP="$T/Talos.app"
PY="$APP/Contents/Resources/python/bin/python3.12"
mkdir -p "$APP/Contents/MacOS" "$(dirname "$PY")"
cp "$T/prog" "$APP/Contents/MacOS/Talos"
printf '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Talos</string><key>CFBundleIdentifier</key><string>app.talos.pysigntest</string></dict></plist>\n' > "$APP/Contents/Info.plist"
cp "$T/prog" "$PY"
seal() { codesign --force --sign - "$APP" 2>/dev/null || bad "the test app could not be signed"; }
expect() {  # expect <exit> <name> [check arguments]
  local want="$1" name="$2" rc; shift 2
  bash "$CHECK" "$APP" "$@" >"$T/log" 2>&1; rc=$?
  [ "$rc" = "$want" ] && ok "$name" || bad "$name (exit $rc: $(cat "$T/log"))"
}
codesign --force --sign - --options runtime "$PY" 2>/dev/null; seal
expect 0 "a python signed with the hardened runtime passes"
expect 1 "without a timestamp it is refused where one is required" --timestamped
codesign --remove-signature "$PY"; seal
expect 1 "an unsigned one is refused"
codesign --force --sign - "$PY" 2>/dev/null; seal
expect 1 "one without the hardened runtime is refused"
codesign --force --sign - --options runtime --entitlements "$HERE/../Resources/entitlements-bun.plist" "$PY" 2>/dev/null; seal
expect 1 "one with entitlements is refused"
rm "$PY"; seal
expect 1 "a tree with no program is a failure, not a pass"
[ $fail = 0 ] && echo "python-signature-check-test: all passed" || { echo "python-signature-check-test: FAILED" >&2; exit 1; }
