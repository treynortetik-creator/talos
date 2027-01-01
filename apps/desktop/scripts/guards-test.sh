#!/usr/bin/env bash
# Shell-level guard tests for the desktop scripts (run by ci.sh). Each case proves a gate really gates.
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE" || exit 1
FAIL=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; FAIL=1; }
# 0b. a clean build passes (selftest included)
CTL="$(mktemp -d)" || exit 1
trap 'rm -rf "$CTL"' EXIT
unset TALOS_HOOKS_SRC
export TALOS_IDENTITY_NAME="talos-test-no-such-identity"   # never touch (or depend on) the owner's real identity
export TALOS_SIGN_ID=-   # ad hoc on purpose: build-app.sh refuses a silent ad hoc fallback
APP="$CTL/Talos.app"
if ! bash scripts/build-app.sh --out "$CTL" >"$CTL/build.log" 2>&1; then
  bad "clean build failed"
  exit 1
fi
grep -q '"worker_hook":"ok"' "$CTL/build.log" || bad "selftest did not accept the bundled hook"
WANT="$(cd ../.. && pwd -P)"
GOT="$(/usr/libexec/PlistBuddy -c "Print :TalosCheckout" "$APP/Contents/Info.plist" 2>/dev/null || true)"
[ "$GOT" = "$WANT" ] || bad "build-app.sh stamped '$GOT', wanted '$WANT'"

# Reuse the debug executable. Packaging, signing and the final selftest still run.
mkdir "$CTL/bin" "$CTL/empty" || exit 1
ln -s "$APP/Contents/MacOS/Talos" "$CTL/bin/TalosDesktop" || exit 1
cat > "$CTL/bin/swift" <<'SH'
#!/bin/bash
[ "$1" = build ] || exit 1
if [ "${!#}" = --show-bin-path ]; then dirname "$0"; fi
SH
chmod +x "$CTL/bin/swift"
refused() {
  local script="$1" evidence="$2"
  if PATH="$CTL/bin:$PATH" bash "$script" --out "$CTL/check" >"$CTL/check.log" 2>&1; then
    bad "build accepted $evidence"
  elif ! grep -Fq "$evidence" "$CTL/check.log"; then
    bad "build stopped before reaching $evidence"
  fi
}
TALOS_SELFTEST_FORCE_FAIL=1 refused scripts/build-app.sh "selftest: forced failure"
TALOS_HOOKS_SRC="$CTL/empty" refused scripts/build-app.sh "permission-relay.py"

# Compare an edited copy with the real commit without ever writing to the checkout.
TREE="$CTL/tree"
mkdir -p "$TREE/apps/desktop" "$TREE/kit/hooks" || exit 1
ln -s "$HERE/scripts" "$HERE/Resources" "$HERE/Sources" "$TREE/apps/desktop/" || exit 1
ln -s "$WANT/scripts" "$WANT/package.json" "$TREE/" || exit 1
cp "$WANT"/kit/hooks/*.py "$TREE/kit/hooks/" || exit 1
echo "# edited" >> "$TREE/kit/hooks/_talos_common.py"
GIT_DIR="$(git rev-parse --absolute-git-dir)" GIT_WORK_TREE="$TREE" refused "$TREE/apps/desktop/scripts/build-app.sh" "kit/hooks/_talos_common.py"
[ ! -e "$CTL/check/Talos.app/Contents/_CodeSignature" ] || bad "signed a modified hook"

PL="$APP/Contents/Info.plist"
KEYS="NSDesktopFolderUsageDescription NSDocumentsFolderUsageDescription NSDownloadsFolderUsageDescription NSNetworkVolumesUsageDescription NSLocalNetworkUsageDescription NSRemovableVolumesUsageDescription NSFileProviderDomainUsageDescription NSAppleEventsUsageDescription NSMicrophoneUsageDescription NSCameraUsageDescription NSContactsUsageDescription NSPhotoLibraryUsageDescription NSAppleMusicUsageDescription NSAppDataUsageDescription"
MISSING=""
for k in $KEYS; do
  v="$(/usr/libexec/PlistBuddy -c "Print :$k" "$PL" 2>/dev/null || true)"
  [ -n "${v// /}" ] || MISSING="$MISSING $k"
done
if [ -z "$MISSING" ]; then ok "all purpose strings present and non-empty"; else bad "purpose strings missing/empty:$MISSING"; fi
if codesign -d -r- "$APP" 2>&1 | grep -q 'cdhash'; then ok "no identity: ad hoc signature (cdhash)"; else bad "expected ad hoc signature"; fi
# A post-signing edit must also be rejected by the built app itself.
HOOK="$APP/Contents/Resources/talos-hooks/permission-relay.py"
chmod u+w "$HOOK" && echo "# edited" >> "$HOOK" && chmod 0444 "$HOOK" || exit 1
if "$APP/Contents/MacOS/Talos" --selftest >/dev/null 2>&1; then bad "accepted an edited permission hook"; fi

if bash scripts/sub-tests-run.sh "$HERE/scripts" auto-update-apply-test.sh keychain-acl-check-test.sh release-publish-test.sh path-leak-test.sh nested-code-test.sh python-signature-check-test.sh python-agent-test.sh bundle-modes-check-test.sh rpath-scrub-test.sh --; then :; else FAIL=1; fi
exit $FAIL
