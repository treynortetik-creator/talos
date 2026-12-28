#!/usr/bin/env bash
# Builds the prebuilt Talos.app that a second Mac installs instead of building: Developer ID signed with the hardened runtime and a
# secure timestamp, notarized by Apple, the ticket stapled, zipped, with a .sha256 file and a small manifest beside the zip.
# The same stapled app also goes into a disk image (make-dmg.sh), signed, notarized and stapled too: a new user opens that and
# double-clicks Talos. Updates and install.sh keep using the zip.
#   release-app.sh [--out DIR] [--arch universal|arm64] [--no-notarize]
#     --out          where the zip, the disk image, their .sha256 files and the manifest go (default: apps/desktop/.build/release)
#     --arch         universal (default: arm64 + x86_64, one binary) or arm64 (Apple Silicon only; an Intel Mac refuses to open it)
#     --no-notarize  a local trial: signed and hardened, but not sent to Apple. The files are named ...-UNNOTARIZED and the
#                    manifest says "notarized": false; install.sh --from-release refuses it (Gatekeeper does not accept it).
# Env (read here, never printed):
#   TALOS_RELEASE_SIGN_ID  the signing identity, as `security find-identity -v -p codesigning` lists it, e.g.
#                          "Developer ID Application: <name> (<TEAM>)". Required. Only a Developer ID Application identity can be
#                          notarized; another one is fine for --no-notarize.
#   TALOS_PUBLIC_COMMIT    the commit the public snapshot repository tags as mac-v<version> (the snapshot of the private commit this is built
#                          from, scripts/publish-public.sh; release-publish.sh requires the same). It is stamped into the app
#                          (TalosSourceCommit) before signing, and checked here against the public tag. Required unless --no-notarize.
#   ASC_KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID  the App Store Connect API key notarytool signs in with: the path of the .p8 file,
#                          its key id and the issuer id. Required unless --no-notarize. Only the path is passed on; the key's
#                          contents are never read or printed here.
# Exit codes: 0 done; 1 a step failed (it says which); 64 bad arguments; 65 something it needs is missing (identity, key, tool).
# The build itself is build-app.sh (--release --no-checkout-stamp --hardened, --universal for universal): the same checks, the
# same sealed hooks, and the app's own --selftest, run on the hardened build.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/.build/release" ARCH=universal NOTARIZE=1
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || { echo "release-app: --out needs a folder" >&2; exit 64; }; OUT="$2"; shift 2 ;;
    --arch)
      [ $# -ge 2 ] || { echo "release-app: --arch needs universal or arm64" >&2; exit 64; }
      case "$2" in universal|arm64) ARCH="$2" ;; *) echo "release-app: --arch is universal or arm64, not $2" >&2; exit 64 ;; esac
      shift 2 ;;
    --no-notarize) NOTARIZE=0; shift ;;
    *) echo "release-app: unknown argument $1" >&2; exit 64 ;;
  esac
done
say() { echo "release-app: $*"; }
die() { echo "release-app: $*" >&2; exit "${2:-1}"; }

# What it needs, all checked before the build starts.
ID="${TALOS_RELEASE_SIGN_ID:-}"
[ -n "$ID" ] || die "set TALOS_RELEASE_SIGN_ID to the signing identity (\"Developer ID Application: ...\")" 65
[ "$ID" != "-" ] || die "a release cannot be signed ad hoc; TALOS_RELEASE_SIGN_ID must name a real identity" 65
IDS="$(security find-identity -v -p codesigning 2>/dev/null || true)"  # read whole: a grep -q pipe can SIGPIPE under pipefail
case "$IDS" in *"\"$ID\""*) true ;; *) false ;; esac \
  || die "no valid codesigning identity called \"$ID\" in this Mac's keychains (security find-identity -v -p codesigning)" 65
if [ "$NOTARIZE" = 1 ]; then
  case "$ID" in "Developer ID Application: "*) ;; *) die "only a \"Developer ID Application\" identity can be notarized; use --no-notarize for a trial with \"$ID\"" 65 ;; esac
  for v in ASC_KEY_PATH ASC_KEY_ID ASC_ISSUER_ID; do [ -n "${!v:-}" ] || die "set $v (the App Store Connect API key notarytool uses), or pass --no-notarize" 65; done
  [ -f "$ASC_KEY_PATH" ] && [ -r "$ASC_KEY_PATH" ] || die "ASC_KEY_PATH does not name a readable file" 65
  xcrun --find notarytool >/dev/null 2>&1 || die "xcrun notarytool is not available (it comes with the Command Line Tools 13 or newer)" 65
  xcrun --find stapler >/dev/null 2>&1 || die "xcrun stapler is not available" 65
  # A release is a commit someone can look at: nothing uncommitted goes into a notarized build.
  [ -z "$(git -C "$REPO" status --porcelain 2>/dev/null)" ] || die "the working tree has uncommitted changes; commit them first (or --no-notarize for a trial)" 65
fi
# The disk image's window is drawn by Finder: ask now, not after Apple's wait.
bash "$HERE/scripts/make-dmg.sh" --check || die "this Mac cannot make the disk image yet (see the line above)" 65

# The public commit to pin: the public tag for this version must name it (checked against the public repository, https only).
PUB_COMMIT="${TALOS_PUBLIC_COMMIT:-}"
if [ "$NOTARIZE" = 1 ] || [ -n "$PUB_COMMIT" ]; then
  [[ "$PUB_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "set TALOS_PUBLIC_COMMIT to the 40-digit public commit the tag names (the app pins it)" 65
  PKG_VERSION="$(node -p 'require(process.argv[1]).version' "$REPO/package.json")"
  PUB_URL="${TALOS_PUBLIC_REPO_URL:-https://github.com/treynortetik-creator/talos}"
  case "$PUB_URL" in https://*) ;; *) die "TALOS_PUBLIC_REPO_URL must be an https address" 65 ;; esac
  TAGLINES="$(GIT_TERMINAL_PROMPT=0 git -c protocol.allow=never -c protocol.https.allow=always ls-remote --tags "$PUB_URL" "refs/tags/mac-v$PKG_VERSION" "refs/tags/mac-v$PKG_VERSION^{}" </dev/null 2>/dev/null)" \
    || die "could not read the tags of $PUB_URL to check mac-v$PKG_VERSION" 65
  TAGSHA="$(printf '%s\n' "$TAGLINES" | awk -v t="refs/tags/mac-v$PKG_VERSION" '$2==t"^{}"{p=$1} $2==t{l=$1} END{print (p!=""?p:l)}')"
  [ "$TAGSHA" = "$PUB_COMMIT" ] || die "the public tag mac-v$PKG_VERSION names '${TAGSHA:-nothing}', not $PUB_COMMIT; push the public snapshot and its tag first" 65
fi

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
# The release's own source tarball, made here from the public commit (git archive, then gzip without a timestamp: the same commit gives the
# same bytes), so the app's first setup downloads OUR asset and checks its sha256, not GitHub's generated archive. It is uploaded as a
# release asset by release-publish.sh and its sha256 is stamped into the app before signing.
SRC_SHA=""
if [ -n "$PUB_COMMIT" ]; then
  SRC_TAR="$OUT/talos-source-mac-v$PKG_VERSION.tar.gz"
  SRC_TMP="$(mktemp -d "${TMPDIR:-/tmp}/talos-source-XXXXXX")"
  GIT_TERMINAL_PROMPT=0 git -c protocol.allow=never -c protocol.https.allow=always clone --quiet "$PUB_URL" "$SRC_TMP/pub" </dev/null \
    || { rm -rf "$SRC_TMP"; die "could not clone $PUB_URL to make the source tarball" 65; }
  git -C "$SRC_TMP/pub" cat-file -e "$PUB_COMMIT^{commit}" || { rm -rf "$SRC_TMP"; die "the public repository has no commit $PUB_COMMIT" 65; }
  git -C "$SRC_TMP/pub" archive --format=tar --prefix="talos-$PKG_VERSION/" "$PUB_COMMIT" | gzip -n -9 > "$SRC_TAR" \
    || { rm -rf "$SRC_TMP"; die "git archive failed" 65; }
  rm -rf "$SRC_TMP"
  SRC_SHA="$(shasum -a 256 "$SRC_TAR" | awk '{print $1}')"
  printf '%s  %s\n' "$SRC_SHA" "$(basename "$SRC_TAR")" > "$SRC_TAR.sha256"
  say "source tarball $(basename "$SRC_TAR"): sha256 $SRC_SHA"
fi
WORK="$OUT/work"
rm -rf "$WORK"
mkdir -p "$WORK"
BUILD_ARGS=(--release --out "$WORK" --no-checkout-stamp --hardened --bundle-tools)
[ "$ARCH" = universal ] && BUILD_ARGS+=(--universal)
say "building ($ARCH, hardened runtime, signed by the identity in TALOS_RELEASE_SIGN_ID)"
TALOS_SOURCE_COMMIT="$PUB_COMMIT" TALOS_SOURCE_SHA256="$SRC_SHA" TALOS_SIGN_ID="$ID" TALOS_REQUIRE_SIGN_ID=1 bash "$HERE/scripts/build-app.sh" "${BUILD_ARGS[@]}"
APP="$WORK/Talos.app"
[ -d "$APP" ] || die "build-app.sh finished but $APP is not there"

# No path of the builder's Mac inside any Mach-O (all slices): refuse before anything goes to Apple.
bash "$HERE/scripts/path-leak-check.sh" "$APP" "$REPO" || die "the build carries paths of this Mac (see the line above); nothing was sent to Apple" 1

# The signature, read back: strict and deep, the hardened runtime flag, a secure timestamp, a team, no clone path inside.
codesign --verify --strict --deep --verbose=1 "$APP" || die "codesign --verify --strict --deep failed on the build"
INFO="$(codesign -dv --verbose=4 "$APP" 2>&1)"
printf '%s\n' "$INFO" | grep -qE '^CodeDirectory .*flags=0x[0-9a-f]*\([^)]*runtime' || die "the build is not signed with the hardened runtime"
printf '%s\n' "$INFO" | grep -q '^Timestamp=' || die "the signature has no secure timestamp (codesign --timestamp needs Apple's timestamp server)"
TEAM="$(printf '%s\n' "$INFO" | sed -n 's/^TeamIdentifier=//p')"
case "$TEAM" in ''|"not set") die "the signature carries no team id (a self-signed identity cannot make a release)" ;; esac
# The release entitlements are in the signature (without them the hardened runtime refuses Apple Events, the microphone, the camera,
# Contacts and Photos with no prompt).
ENTS="$(codesign -d --entitlements - --xml "$APP" 2>/dev/null)"
for k in $(sed -n 's/.*<key>\(com\.apple\.security\.[a-z.-]*\)<\/key>.*/\1/p' "$HERE/Resources/entitlements-release.plist"); do
  case "$ENTS" in *"<key>$k</key><true/>"*) ;; *) die "the signature does not carry the entitlement $k" ;; esac
done
/usr/libexec/PlistBuddy -c 'Print :TalosCheckout' "$APP/Contents/Info.plist" >/dev/null 2>&1 \
  && die "the build carries TalosCheckout (a path on this Mac); a prebuilt app must not"
GOT_ARCHS="$(lipo -archs "$APP/Contents/MacOS/Talos")"
if [ "$ARCH" = universal ]; then
  case " $GOT_ARCHS " in *" arm64 "*) ;; *) die "the universal build has no arm64 slice ($GOT_ARCHS)" ;; esac
  case " $GOT_ARCHS " in *" x86_64 "*) ;; *) die "the universal build has no x86_64 slice ($GOT_ARCHS)" ;; esac
fi

# The bundled tools: each signed with this identity's team under the hardened runtime (notarization refuses unsigned nested code),
# bun with its engine's entitlements and tmux without any, a licence text for each, and no library outside the system in tmux.
[ -z "$PUB_COMMIT" ] || [ "$(/usr/libexec/PlistBuddy -c 'Print :TalosSourceCommit' "$APP/Contents/Info.plist" 2>/dev/null)" = "$PUB_COMMIT" ] || die "the build does not carry the public commit it was asked to pin (TalosSourceCommit)"
[ -z "$SRC_SHA" ] || [ "$(/usr/libexec/PlistBuddy -c 'Print :TalosSourceSHA256' "$APP/Contents/Info.plist" 2>/dev/null)" = "$SRC_SHA" ] || die "the build does not carry the source tarball's sha256 (TalosSourceSHA256)"
[ -s "$APP/Contents/Resources/claude-install.sh" ] || die "the build has no bundled Claude Code installer"
[ -s "$APP/Contents/Resources/licenses/python.txt" ] || die "the build has no licence text for the bundled python"
bash "$HERE/scripts/python-signature-check.sh" "$APP" --timestamped || die "the bundled python is not signed as notarization needs (see above)"
for tool in bun tmux; do
  T="$APP/Contents/Helpers/$tool"
  [ -x "$T" ] || die "the build has no bundled $tool"
  codesign --verify --strict "$T" || die "the bundled $tool does not verify"
  TI="$(codesign -dv --verbose=4 "$T" 2>&1)"
  printf '%s\n' "$TI" | grep -qE '^CodeDirectory .*flags=0x[0-9a-f]*\([^)]*runtime' || die "the bundled $tool is not signed with the hardened runtime"
  [ "$(printf '%s\n' "$TI" | sed -n 's/^TeamIdentifier=//p')" = "$TEAM" ] || die "the bundled $tool is signed by another team than the app"
  [ -s "$APP/Contents/Resources/licenses/$tool.txt" ] || die "the build has no licence text for the bundled $tool"
done
# The server's two database modules: codesign does not count programs in Resources as nested code, so each is asked by itself, as above.
for arch in arm64 x64; do
  T="$APP/Contents/Resources/server/node_modules/better-sqlite3/prebuilds/darwin-$arch.node"
  [ -s "$T" ] || die "the build has no database module for $arch"
  codesign --verify --strict "$T" || die "the database module for $arch does not verify"
  TI="$(codesign -dv --verbose=4 "$T" 2>&1)"
  printf '%s\n' "$TI" | grep -qE '^CodeDirectory .*flags=0x[0-9a-f]*\([^)]*runtime' || die "the database module for $arch is not signed with the hardened runtime"
  [ "$(printf '%s\n' "$TI" | sed -n 's/^TeamIdentifier=//p')" = "$TEAM" ] || die "the database module for $arch is signed by another team than the app"
done
codesign -d --entitlements - --xml "$APP/Contents/Helpers/bun" 2>/dev/null | grep -q 'cs.allow-jit' || die "the bundled bun lacks its JIT entitlement (it would crash under the hardened runtime)"
# The signed bun must really start, and load the server's database module: a new Mac runs its whole setup with it.
(cd "$APP/Contents/Resources" && env -i PATH=/usr/bin:/bin "$APP/Contents/Helpers/bun" --no-env-file --no-install -e '
  const fs = require("node:fs"), db = "./server/node_modules/better-sqlite3"
  if (fs.existsSync(db)) { const D = require(fs.realpathSync(db)); new D(":memory:").prepare("select 1").get() }') \
  || die "the bundled bun does not start, or cannot load the server's database module"
/usr/bin/otool -L "$APP/Contents/Helpers/tmux" | grep -E '^[[:space:]]' | awk '{print $1}' | grep -vE '^(/usr/lib/|/System/)' && die "the bundled tmux depends on a library outside the system"
# The signed tmux must really start (#1435: a build that printed its version still crashed on every start). Each slice this Mac can run is
# asked on a private socket; a crash or a non-zero exit stops the release. An x86_64 slice with no Rosetta here cannot be asked: it says so.
for slice in $(lipo -archs "$APP/Contents/Helpers/tmux"); do
  if [ "$slice" != "$(uname -m)" ] && ! /usr/bin/arch "-$slice" /usr/bin/true >/dev/null 2>&1; then
    echo "release-app: NOT PROBED: the $slice slice of the bundled tmux cannot run on this Mac" >&2; continue
  fi
  bash "$HERE/scripts/tmux-probe.sh" "$APP/Contents/Helpers/tmux" --arch "$slice" || die "the bundled tmux ($slice) crashes or fails when it starts"
done

VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
BUILD_NUM="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Contents/Info.plist")"
GIT_SHA="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
BASE="Talos-$VERSION-$ARCH"
[ "$NOTARIZE" = 1 ] || BASE="$BASE-UNNOTARIZED"
ZIP="$OUT/$BASE.zip"
DMG="$OUT/$BASE.dmg"

notarize() {  # notarize <file> <what it is>: sends it to Apple and waits; anything but Accepted stops the release
  local RESULT STATUS SUB_ID
  say "sending the $2 to Apple's notary service and waiting for its answer (usually a few minutes)"
  # Only the key's path, id and issuer go on the command line; its contents stay in the file.
  RESULT="$WORK/notary-$2.json"
  if ! xcrun notarytool submit "$1" --key "$ASC_KEY_PATH" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" \
      --wait --timeout 45m --output-format json > "$RESULT"; then
    die "notarytool submit failed (its answer is in $RESULT)"
  fi
  STATUS="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.status||""))' "$RESULT")"
  SUB_ID="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.id||""))' "$RESULT")"
  if [ "$STATUS" != Accepted ]; then
    if [[ "$SUB_ID" =~ ^[A-Za-z0-9-]+$ ]]; then
      xcrun notarytool log "$SUB_ID" --key "$ASC_KEY_PATH" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" "$WORK/notary-log-$2.json" >/dev/null 2>&1 || true
    fi
    die "Apple did not accept the $2 (status: ${STATUS:-none}); the reasons are in $WORK/notary-log-$2.json"
  fi
  say "notarized the $2 (submission $SUB_ID)"
}

STAPLED=false
if [ "$NOTARIZE" = 1 ]; then
  SUBMIT="$WORK/submit.zip"
  ditto -c -k --keepParent "$APP" "$SUBMIT"
  notarize "$SUBMIT" build
  xcrun stapler staple "$APP" || die "stapler could not staple the ticket to the app"
  xcrun stapler validate "$APP" || die "the stapled ticket does not validate"
  STAPLED=true
  # What a Mac that downloads it will ask: Gatekeeper must accept it as notarized Developer ID.
  ASSESS="$(spctl --assess --type execute --verbose=2 "$APP" 2>&1)" || die "Gatekeeper refuses the notarized build: $ASSESS"
  case "$ASSESS" in *"source=Notarized Developer ID"*) ;; *) die "Gatekeeper accepted the build but not as notarized Developer ID: $ASSESS" ;; esac
  codesign --verify --strict --deep "$APP" || die "the app no longer verifies after stapling"
fi

rm -f "$ZIP" "$ZIP.sha256" "$DMG" "$DMG.sha256" "$OUT/$BASE.manifest.json"
ditto -c -k --keepParent "$APP" "$ZIP"
SHA="$(shasum -a 256 "$ZIP" | awk '{print $1}')"
printf '%s  %s\n' "$SHA" "$(basename "$ZIP")" > "$ZIP.sha256"

# The disk image, around the same stapled app. (release-cut.sh takes what is printed after this line as the reason when it fails.)
say "making the disk image"
bash "$HERE/scripts/make-dmg.sh" "$APP" "$DMG" "$ID" || die "could not make the disk image (see the line above)"
if [ "$NOTARIZE" = 1 ]; then
  notarize "$DMG" disk-image
  xcrun stapler staple "$DMG" || die "stapler could not staple the ticket to the disk image"
  xcrun stapler validate "$DMG" || die "the disk image's stapled ticket does not validate"
  ASSESS="$(spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG" 2>&1)" || die "Gatekeeper refuses the disk image: $ASSESS"
  case "$ASSESS" in *"source=Notarized Developer ID"*) ;; *) die "Gatekeeper accepted the disk image but not as notarized Developer ID: $ASSESS" ;; esac
fi
DMGSHA="$(shasum -a 256 "$DMG" | awk '{print $1}')"
printf '%s  %s\n' "$DMGSHA" "$(basename "$DMG")" > "$DMG.sha256"
NOTARIZED="$([ "$NOTARIZE" = 1 ] && echo true || echo false)"
M_VERSION="$VERSION" M_BUILD="$BUILD_NUM" M_SHA="$GIT_SHA" M_ZIP="$(basename "$ZIP")" M_ZIPSHA="$SHA" M_DMG="$(basename "$DMG")" M_DMGSHA="$DMGSHA" M_ARCH="$ARCH" \
M_ARCHS="$GOT_ARCHS" M_TEAM="$TEAM" M_NOTARIZED="$NOTARIZED" M_STAPLED="$STAPLED" node -e '
const e = process.env
const m = {
  app: "Talos.app", bundle_id: "app.talos.desktop", version: e.M_VERSION, build: e.M_BUILD, git_sha: e.M_SHA, source_sha: e.M_SHA,
  zip: e.M_ZIP, sha256: e.M_ZIPSHA, dmg: e.M_DMG, dmg_sha256: e.M_DMGSHA, arch: e.M_ARCH, slices: e.M_ARCHS.split(/\s+/).filter(Boolean), team_id: e.M_TEAM,
  hardened_runtime: true, notarized: e.M_NOTARIZED === "true", stapled: e.M_STAPLED === "true",
  built_at: new Date().toISOString(),
}
process.stdout.write(JSON.stringify(m, null, 2) + "\n")' > "$OUT/$BASE.manifest.json"
rm -rf "$WORK"
say "zip:      $ZIP"
say "sha256:   $SHA"
say "image:    $DMG (for a new user: open it, double-click Talos)"
say "manifest: $OUT/$BASE.manifest.json"
say "team:     $TEAM ($GOT_ARCHS; notarized: $NOTARIZED)"
say "install on another Mac, from its own clone: bash apps/desktop/scripts/install.sh --from-release <https url of the zip> --sha256 $SHA --team $TEAM"
