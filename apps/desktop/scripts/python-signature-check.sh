#!/usr/bin/env bash
# python-signature-check.sh <Talos.app> [--timestamped]: every Mach-O file under Contents/Resources/python must carry its own valid
# signature, with the hardened runtime, no entitlements, and the same team as the app, in each architecture slice. With
# --timestamped (a build signed by a real identity) each also needs a secure timestamp. The app must already be signed.
# codesign does not count programs in Resources as nested code, so the outer signature says nothing about theirs.
# Exit 0 all held; 1 one did not (each is named), or there is no python tree or no program in it; 64 bad arguments.
set -uo pipefail
APP="${1:-}" STAMPED=0
[ -n "$APP" ] && [ -d "$APP/Contents" ] || { echo "python-signature-check: needs a .app folder with a Contents folder" >&2; exit 64; }
case "${2:-}" in "") ;; --timestamped) STAMPED=1 ;; *) echo "python-signature-check: unknown argument $2" >&2; exit 64 ;; esac
TREE="$APP/Contents/Resources/python"
[ -d "$TREE" ] || { echo "python-signature-check: there is no python tree at $TREE" >&2; exit 1; }
team_of() { printf '%s\n' "$1" | sed -n 's/^TeamIdentifier=//p'; }
APPINFO="$(codesign -dv --verbose=4 "$APP" 2>&1)" || { echo "python-signature-check: the app itself is not signed" >&2; exit 1; }
TEAM="$(team_of "$APPINFO")"
bad=0 count=0
fail() { echo "python-signature-check: ${f#"$APP"/}: $*" >&2; bad=1; }
while IFS= read -r -d '' f; do
  IFS= read -r kind < <(file -b -h -- "$f" 2>/dev/null) || true
  case "$kind" in Mach-O*) ;; *) continue ;; esac
  count=$((count + 1))
  codesign --verify --strict "$f" 2>/dev/null || { fail "is not signed, or its signature does not verify"; continue; }
  archs="$(lipo -archs "$f" 2>/dev/null)" || { fail "its architectures could not be read"; continue; }
  for a in $archs; do
    info="$(codesign -dv --verbose=4 --arch "$a" "$f" 2>&1)" || { fail "the $a slice has no signature"; continue; }
    printf '%s\n' "$info" | grep -qE '^CodeDirectory .*flags=0x[0-9a-f]*\([^)]*runtime' || fail "the $a slice lacks the hardened runtime"
    [ "$(team_of "$info")" = "$TEAM" ] || fail "the $a slice is signed by another team than the app"
    if [ "$STAMPED" = 1 ]; then printf '%s\n' "$info" | grep -q '^Timestamp=' || fail "the $a slice has no secure timestamp"; fi
    ents="$(codesign -d --arch "$a" --entitlements - --xml "$f" 2>/dev/null)"
    case "$ents" in *"<key>"*) fail "the $a slice carries entitlements; python gets none" ;; esac
  done
done < <(find "$TREE" -type f -print0)
[ "$count" -gt 0 ] || { echo "python-signature-check: no program found under $TREE" >&2; exit 1; }
[ "$bad" = 0 ] || exit 1
echo "python-signature-check: $count program files signed ($([ "$STAMPED" = 1 ] && echo 'hardened runtime, timestamped' || echo 'hardened runtime'))"
