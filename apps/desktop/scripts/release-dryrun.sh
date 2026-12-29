#!/usr/bin/env bash
# release-dryrun.sh [--out DIR]: the release build's own steps without a Developer ID or Apple, so the bugs a real cut finds are found
# on an ordinary run instead. One universal build with the pinned bun and tmux bundled (build-app.sh --release --universal
# --bundle-tools --no-checkout-stamp, signed ad hoc: TALOS_SIGN_ID=-, no hardened runtime, no notarization), then check both the universal app and its arm64 copy:
#   1. the expected slices of the app, python and the two helpers, plus one database module per chip when the server is bundled
#   2. every one carries a valid signature, the python one with the hardened runtime (python-signature-check.sh); running python writes
#      nothing into the app, and codesign --verify --deep --strict accepts the whole of it
#   3. path-leak-check.sh on the result (what release-app.sh runs before it sends anything to Apple)
# Env: TALOS_TOOLS_CACHE (the bundle-tools downloads and the built tmux; set it to a folder that outlives the run, or the run
# downloads and builds tmux again). Exit 0 all held; 1 a step failed (it says which); 64 bad arguments.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || { echo "release-dryrun: --out needs a folder" >&2; exit 64; }; OUT="$2"; shift 2 ;;
    *) echo "release-dryrun: unknown argument $1" >&2; exit 64 ;;
  esac
done
REPO="$(cd ../.. && pwd)"
OWN=0
if [ -z "$OUT" ]; then OUT="$(mktemp -d "${TMPDIR:-/tmp}/talos-release-dryrun-XXXXXX")"; OWN=1; fi
[ "$OWN" = 0 ] || trap 'rm -rf "$OUT"' EXIT
APP="$OUT/Talos.app"
die() { echo "release-dryrun: $*" >&2; exit 1; }
# A retry may reuse an Apple ticket only for the same bytes.
(
  d="$(mktemp -d)"
  trap 'rm -rf "$d"' EXIT
  cat >"$d/xcrun" <<'STUB'
#!/bin/bash
case "$2" in
  submit) printf '{"id":"%s"}' "$(cat "$3")" ;;
  wait) if [ "$3" = changed ]; then echo '{"status":"Invalid"}'; else echo '{"status":"Accepted"}'; fi ;;
  log) echo '{"reason":"bad signature"}' ;;
  *) exit 1 ;;
esac
STUB
  chmod +x "$d/xcrun"
  batch() {
    PATH="$d:$PATH" ASC_KEY_PATH=/dev/null ASC_KEY_ID=test ASC_ISSUER_ID=test \
      bash scripts/release-notarize.sh "$d/notary" disk-image "$d/arm64.dmg" "$d/universal.dmg"
  }
  echo arm64 >"$d/arm64.dmg"
  echo universal >"$d/universal.dmg"
  batch
  mkdir "$d/work" && touch "$d/work/signed"
  echo changed >"$d/arm64.dmg"
  if batch 2>"$d/error"; then die "Apple's approval was reused for a different image"; fi
  grep -q 'arm64.dmg.*Apple did not accept' "$d/error" || die "the rejected image was not named"
  grep -q 'bad signature' "$d/notary/arm64.dmg.apple.json" || die "Apple's log was not saved"
  [ ! -e "$d/notary/arm64.dmg.sent" ] && [ ! -e "$d/work/signed" ] || die "the rejected build would be reused"
)
t0=$(date +%s)
TALOS_SIGN_ID=- bash scripts/build-app.sh --release --universal --also-arm64 --bundle-tools --no-checkout-stamp --out "$OUT" || die "the universal build failed"
[ -d "$APP" ] || die "the build finished but $APP is not there"
echo "release-dryrun: build took $(( $(date +%s) - t0 ))s"
for arch in universal arm64; do
  APP="$OUT/Talos.app"
  [ "$arch" != arm64 ] || APP="$OUT/arm64/Talos.app"
  listed="$(bash scripts/nested-code.sh "$APP")" || die "nested-code.sh failed"
  PY="$APP/Contents/Resources/python/bin/python3"
  want="$APP/Contents/Resources/python/bin/python3.12
$APP/Contents/Helpers/bun
$APP/Contents/Helpers/tmux"
  DB="$APP/Contents/Resources/server/node_modules/better-sqlite3/prebuilds"
  if [ "${TALOS_APP_OWN_SERVER:-1}" != 0 ]; then
    [ "$arch" != universal ] || want="$DB/darwin-x64.node
$want"
    want="$DB/darwin-arm64.node
$want"
  fi
  [ "$listed" = "$want" ] || die "the nested code listing differs from the expected files:
$listed"
  while IFS= read -r f; do
    archs="$(lipo -archs "$f" 2>&1)" || die "$(basename "$f") is not a Mach-O lipo can read: $archs"
    case "$f" in
      "$DB/darwin-arm64.node") [ "$archs" = arm64 ] || die "expected arm64 in $f (has: $archs)" ;;
      "$DB/darwin-x64.node") [ "$archs" = x86_64 ] || die "expected x86_64 in $f (has: $archs)" ;;
      *)
        case " $archs " in *" arm64 "*) ;; *) die "$(basename "$f") has no arm64 slice (has: $archs)" ;; esac
        if [ "$arch" = universal ]; then
          case " $archs " in *" x86_64 "*) ;; *) die "$(basename "$f") has no x86_64 slice (has: $archs)" ;; esac
        else
          [ "$archs" = arm64 ] || die "expected only arm64 in $f (has: $archs)"
        fi
        ;;
    esac
    [ "$f" != "$APP/Contents/MacOS/Talos" ] || continue  # verified with its bundle below
    codesign --verify --strict "$f" 2>&1 || die "$(basename "$f") has no valid signature"
  done <<< "$listed
$APP/Contents/MacOS/Talos"
  bash scripts/python-signature-check.sh "$APP" || die "the bundled python is not signed as it must be"
  # nothing may write into the signed app: python runs (without -B, as anyone would run it), the tree stays the same, the seal holds
  before="$(cd "$APP" && find . | LC_ALL=C sort)"
  env -i HOME="$OUT" "$PY" -I -c 'import argparse, asyncio, csv, ctypes, email.message, http.client, json, logging, plistlib, shutil, sqlite3, ssl, subprocess, tarfile, urllib.request, uuid, xml.etree.ElementTree, zipfile, zoneinfo' \
    || die "the bundled python does not run from inside the app"
  # what an agent finds as python3: it runs, refuses pip with the one text, and pip's own marker says the same (PATH=/bin: this Mac's own python would get the call)
  AGENT="$APP/Contents/Resources/python/agent-bin"
  env -i HOME="$OUT" PATH=/bin "$AGENT/python3" -c 'import sys' || die "the agent's python3 does not run a script"
  rc=0; said="$(env -i HOME="$OUT" PATH=/bin "$AGENT/pip3" install x 2>&1)" || rc=$?  # it is meant to fail; set -e must not end the run
  [ "$rc" = 1 ] && [ "$said" = "$(cat Resources/python-agent/refusal.txt)" ] || die "the agent's pip3 is not refused as it must be (exit $rc): $said"
  grep -qF -- "$(sed -n 2p Resources/python-agent/refusal.txt)" "$APP"/Contents/Resources/python/lib/python3.*/EXTERNALLY-MANAGED \
    || die "EXTERNALLY-MANAGED does not carry the refusal text"
  [ "$before" = "$(cd "$APP" && find . | LC_ALL=C sort)" ] || die "running the bundled python wrote into the app"
  codesign --verify --deep --strict --verbose=1 "$APP" || die "codesign --verify --deep --strict refuses the app"
  grep -q '^----- LICENSE.openssl-3.txt' "$APP/Contents/Resources/licenses/python.txt" || die "the app lacks the licences of the libraries inside python"
  bash scripts/path-leak-check.sh "$APP" "$REPO" || die "the build carries paths of this Mac (see above)"
done
echo "release-dryrun: ok in $(( $(date +%s) - t0 ))s"
