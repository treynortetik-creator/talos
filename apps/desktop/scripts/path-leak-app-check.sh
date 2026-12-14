#!/usr/bin/env bash
# path-leak-app-check.sh <Talos.app> <checkout path>: path-leak-check.sh on a packed app made for this Mac. That app carries one intended
# path, TalosCheckout in Info.plist (build-app.sh stamps the clone's path for install.sh), so the check runs on a copy with that one key
# removed: everything else in the app must carry no path of this Mac. The copy is in a temp folder that is removed on exit.
# Exit codes are path-leak-check.sh's (0 clean, 1 found, 2 unreadable, 64 bad use).
set -uo pipefail
APP="${1:-}"; CHECKOUT="${2:-}"
[ -d "$APP" ] || { echo "path-leak-app-check: usage: path-leak-app-check.sh <Talos.app> <checkout path>" >&2; exit 64; }
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/talos-path-leak-XXXXXX")" || exit 2
trap 'rm -rf "$T"' EXIT
cp -R "$APP" "$T/app.app" || exit 2
plutil -remove TalosCheckout "$T/app.app/Contents/Info.plist" 2>/dev/null || true # absent (a --no-checkout-stamp build) is fine
bash "$HERE/path-leak-check.sh" "$T/app.app" "$CHECKOUT"
