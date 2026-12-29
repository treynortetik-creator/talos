#!/usr/bin/env bash
# Ported from t3code scripts/build-desktop-artifact.ts, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
# (T3's window size, icon places, volume name per version and the picture made at two sizes; T3 hands them to electron-builder, here
# hdiutil and Finder do the work.) Opening the finished image read-only to check it is from .github/workflows/release-desktop.yml there.
#
# Makes the disk image a new Mac user opens: Talos and the words "Double-click Talos." On a first install Talos then moves itself into
# Applications (AppMover.swift). The link to Applications is still in the image, below what the window shows, for people who drag; the
# picture reaches down behind it.
#   make-dmg.sh <Talos.app> <out.dmg> <signing identity>   the image, signed; release-app.sh has Apple notarize it and staples it
#   make-dmg.sh --check                                    only ask whether this Mac can make one (release-cut.sh and release-app.sh, before they start)
# The app goes in as it is: give it the stapled one. Finder draws the window, so this needs a signed-in desktop, and macOS asks once
# whether the program running it may control Finder. Exit 0 done; 1 a step failed (it says which, and no image is left); 64 bad arguments.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
die() { echo "make-dmg: $1" >&2; exit "${2:-1}"; }
finder_ready() {
  osascript -e 'with timeout of 120 seconds' -e 'tell application "Finder" to get name of startup disk' -e 'end timeout' >/dev/null 2>&1 \
    || die "Finder did not answer. Run this in the signed-in desktop, and allow it to control Finder in System Settings, Privacy & Security, Automation, then try again"
}
if [ "${1:-}" = --check ] && [ $# = 1 ]; then finder_ready; exit 0; fi
[ $# = 3 ] || die "usage: make-dmg.sh <Talos.app> <out.dmg> <signing identity> | --check" 64
APP="$1" OUT="$2" ID="$3"
[ -d "$APP" ] || die "$APP is not there"
rm -f "$OUT"
finder_ready
VERSION="$(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist")" || die "could not read the app's version"
# Finder keeps a window's picture by volume name, so each version gets its own name.
VOLUME="Talos $VERSION Installer"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/talos-dmg-XXXXXX")"
MOUNTED="" DONE=0
unmount() {  # Finder or Spotlight can hold a fresh volume for a moment
  local i
  for i in 1 2 3 4 5; do hdiutil detach "$MOUNTED" -quiet 2>/dev/null && { MOUNTED=""; return 0; }; sleep 2; done
  hdiutil detach "$MOUNTED" -force -quiet && MOUNTED=""
}
cleanup() {
  [ -z "$MOUNTED" ] || unmount || echo "make-dmg: $MOUNTED is still open; eject it in Finder" >&2
  # never delete through a volume that is still mounted inside the work folder
  [ -n "$MOUNTED" ] || rm -rf "$WORK"
  [ "$DONE" = 1 ] || rm -f "$OUT"
}
trap cleanup EXIT

STAGE="$WORK/stage"
mkdir -p "$STAGE/.background"
ditto "$APP" "$STAGE/Talos.app" || die "could not copy Talos into the image"
ln -s /Applications "$STAGE/Applications"
SVG="$HERE/Resources/dmg/dmg-background.svg"
sips -s format png -z 864 640 "$SVG" --out "$WORK/background-1x.png" >/dev/null || die "could not draw the window's picture"
sips -s format png -z 1728 1280 "$SVG" --out "$WORK/background-2x.png" >/dev/null || die "could not draw the window's picture"
tiffutil -cathidpicheck "$WORK/background-1x.png" "$WORK/background-2x.png" -out "$STAGE/.background/background.tiff" >/dev/null 2>&1 \
  || die "could not put the two sizes of the window's picture together"

# A writable image first, so Finder can save the window's layout in it.
MB=$(( $(du -sk "$STAGE" | awk '{print $1}') / 1024 + 64 ))
hdiutil create -quiet -srcfolder "$STAGE" -volname "$VOLUME" -fs HFS+ -format UDRW -size "${MB}m" "$WORK/rw.dmg" || die "hdiutil could not make the image"
MOUNTED="$(hdiutil attach "$WORK/rw.dmg" -readwrite -noverify -noautoopen | awk -F'\t' '/\/Volumes\// { print $NF }')" || die "hdiutil could not open the image"
[ -n "$MOUNTED" ] || die "hdiutil could not open the image"
[ "$(basename "$MOUNTED")" = "$VOLUME" ] || die "another \"$VOLUME\" is open; eject it in Finder and try again"
# Finder can need a moment before it knows the new disk (12/28: a finished release stopped here).
for _ in $(seq 30); do
  [ "$(osascript -e 'on run a' -e 'tell application "Finder" to exists disk (item 1 of a)' -e 'end run' "$VOLUME" 2>/dev/null)" = true ] && break
  sleep 1
done
osascript - "$VOLUME" >/dev/null <<'APPLESCRIPT' || die "Finder could not lay out the window"
on run argv
  with timeout of 120 seconds
    tell application "Finder"
      tell disk (item 1 of argv)
        open
        set current view of container window to icon view
        set toolbar visible of container window to false
        set statusbar visible of container window to false
        set bounds of container window to {200, 120, 840, 552}
        set theOptions to icon view options of container window
        set arrangement of theOptions to not arranged
        set icon size of theOptions to 120
        set text size of theOptions to 12
        set background picture of theOptions to file ".background:background.tiff"
        set position of item "Talos.app" to {320, 214}
        set position of item "Applications" to {320, 640}
        update without registering applications
        delay 2
        close
      end tell
    end tell
  end timeout
end run
APPLESCRIPT
for _ in $(seq 30); do [ -s "$MOUNTED/.DS_Store" ] && break; sleep 1; done
[ -s "$MOUNTED/.DS_Store" ] || die "Finder did not save the window's layout"
sync
unmount || die "could not close the image; eject \"$VOLUME\" in Finder and try again"

# LZMA: a quarter smaller than zlib, and every macOS since 10.15 opens it (Talos needs 14)
hdiutil convert "$WORK/rw.dmg" -quiet -format ULMO -o "$OUT" || die "hdiutil could not compress the image"
codesign --force --sign "$ID" --timestamp "$OUT" || die "codesign could not sign the image"
codesign --verify --strict "$OUT" || die "the image's signature does not verify"

# The finished image, opened read-only: the very app that was given, still signed, with the link and the layout.
mkdir "$WORK/check"
hdiutil attach "$OUT" -readonly -nobrowse -noautoopen -mountpoint "$WORK/check" >/dev/null || die "the finished image does not open"
MOUNTED="$WORK/check"
diff -r "$APP" "$MOUNTED/Talos.app" >/dev/null || die "the Talos in the image is not the one that was given"
codesign --verify --strict --deep "$MOUNTED/Talos.app" || die "the Talos in the image does not verify"
[ "$(readlink "$MOUNTED/Applications")" = /Applications ] || die "the image has no link to Applications"
[ -s "$MOUNTED/.DS_Store" ] && [ -s "$MOUNTED/.background/background.tiff" ] || die "the image lost its window layout"
unmount || die "could not close the finished image; eject it in Finder"
DONE=1
echo "make-dmg: $OUT"
