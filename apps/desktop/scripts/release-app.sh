#!/usr/bin/env bash
# Builds the prebuilt Talos.app that a second Mac installs instead of building: Developer ID signed with the hardened runtime and a
# secure timestamp, notarized by Apple, the ticket stapled, zipped, with a .sha256 file and a small manifest beside the zip.
# Two disk images from one build, each signed, notarized and stapled. Updates and install.sh keep using the universal zip.
#   release-app.sh [--out DIR] [--arch universal|arm64] [--no-notarize]
#     --out          where the zip, the disk images, their .sha256 files and the manifest go (default: apps/desktop/.build/release)
#     --arch         universal (default: both images and one universal zip) or arm64 (only the smaller image, no update files)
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
# The build itself is build-app.sh (--release --no-checkout-stamp --hardened, --universal --also-arm64): the same checks, the
# same sealed hooks, and the app's own --selftest, run on the hardened build.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/.build/release" ARCH=universal NOTARIZE=1 SNAPSHOT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || { echo "release-app: --out needs a folder" >&2; exit 64; }; OUT="$2"; shift 2 ;;
    --snapshot) [ $# -ge 2 ] || exit 64; SNAPSHOT="$2"; shift 2 ;;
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
  || die "no valid codesigning identity matching TALOS_RELEASE_SIGN_ID in this Mac's keychains (security find-identity -v -p codesigning)" 65
if [ "$NOTARIZE" = 1 ]; then
  case "$ID" in "Developer ID Application: "*) ;; *) die "only a \"Developer ID Application\" identity can be notarized; use --no-notarize for a trial" 65 ;; esac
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
  if [ -n "$SNAPSHOT" ]; then
    # The cut pins this local commit before CI finishes. Only the later tag push and manifest signing use the public repo.
    [ "$(git -C "$SNAPSHOT" rev-parse HEAD)" = "$PUB_COMMIT" ] &&
      [ "$(git -C "$SNAPSHOT" log -1 --format='%(trailers:key=Talos-Source,valueonly)')" = "$(git -C "$REPO" rev-parse HEAD)" ] ||
      die "the snapshot is not the public commit for this checkout" 65
  else
    PUB_URL="${TALOS_PUBLIC_REPO_URL:-https://github.com/treynortetik-creator/talos}"
    case "$PUB_URL" in https://*) ;; *) die "TALOS_PUBLIC_REPO_URL must be an https address" 65 ;; esac
    TAGLINES="$(GIT_TERMINAL_PROMPT=0 git -c protocol.allow=never -c protocol.https.allow=always ls-remote --tags "$PUB_URL" "refs/tags/mac-v$PKG_VERSION" "refs/tags/mac-v$PKG_VERSION^{}" </dev/null 2>/dev/null)" \
      || die "could not read the tags of $PUB_URL to check mac-v$PKG_VERSION" 65
    TAGSHA="$(printf '%s\n' "$TAGLINES" | awk -v t="refs/tags/mac-v$PKG_VERSION" '$2==t"^{}"{p=$1} $2==t{l=$1} END{print (p!=""?p:l)}')"
    [ "$TAGSHA" = "$PUB_COMMIT" ] || die "the public tag mac-v$PKG_VERSION names '${TAGSHA:-nothing}', not $PUB_COMMIT; push the public snapshot and its tag first" 65
  fi
fi

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
# Make both archives from the pinned public commit. Each hash goes into the app before signing and is checked by release-publish.sh.
SRC_SHA="" SETUP_SHA=""
if [ -n "$PUB_COMMIT" ]; then
  SRC_TAR="$OUT/talos-source-mac-v$PKG_VERSION.tar.gz"
  SRC_TMP="$(mktemp -d "${TMPDIR:-/tmp}/talos-source-XXXXXX")"
  if [ -z "$SNAPSHOT" ]; then
    GIT_TERMINAL_PROMPT=0 git -c protocol.allow=never -c protocol.https.allow=always clone --quiet "$PUB_URL" "$SRC_TMP/pub" </dev/null \
      || { rm -rf "$SRC_TMP"; die "could not clone $PUB_URL to make the source tarball" 65; }
    SNAPSHOT="$SRC_TMP/pub"
  fi
  git -C "$SNAPSHOT" cat-file -e "$PUB_COMMIT^{commit}" || { rm -rf "$SRC_TMP"; die "the public repository has no commit $PUB_COMMIT" 65; }
  # Leave out the Mac build, original art and tests. Keep workspace manifests and the web build inputs for refresh-local.sh.
  # CloneProvisioner puts these folders back from the pinned commit on a Mac with git.
  git -C "$SNAPSHOT" show "$PUB_COMMIT:apps/desktop/scripts/source-omit.txt" > "$SRC_TMP/omit" \
    || { rm -rf "$SRC_TMP"; die "missing source folder list" 65; }
  SKIP=()
  while IFS= read -r folder || [ -n "$folder" ]; do
    [[ "$folder" =~ ^[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)*$ ]] && [ "$(git -C "$SNAPSHOT" cat-file -t "$PUB_COMMIT:$folder")" = tree ] \
      || { rm -rf "$SRC_TMP"; die "invalid source folder: $folder" 65; }
    SKIP+=(":(top,exclude)$folder")
  done < "$SRC_TMP/omit"
  git -C "$SNAPSHOT" archive --format=tar --prefix="talos-$PKG_VERSION/" "$PUB_COMMIT" -- . "${SKIP[@]}" | gzip -n -9 > "$SRC_TAR" \
    || { rm -rf "$SRC_TMP"; die "git archive failed" 65; }
  # Older updaters need the self-contained gzip above. First setup already has the web assets in the signed server.
  # Keep their hashes in the smaller archive so a rebuilt local relay gets the same files. macOS tar reads xz itself.
  if [ "${TALOS_APP_OWN_SERVER:-1}" != 0 ]; then
    SETUP_TAR="$OUT/talos-setup-mac-v$PKG_VERSION.tar.xz"
    PREFIX="talos-$PKG_VERSION"
    /usr/bin/tar -xzf "$SRC_TAR" -C "$SRC_TMP" "$PREFIX/apps/web/public"
    WEB_FILES="$(node "$REPO/apps/relay/scripts/mac-web.mjs" "$SRC_TMP/$PREFIX/apps/web/public")"
    [ -n "$WEB_FILES" ] || die "no web files to take from the app"
    git -C "$SNAPSHOT" archive --format=tar --prefix="$PREFIX/" --add-virtual-file="$PREFIX/apps/web/public.sha256:$WEB_FILES" \
      "$PUB_COMMIT" -- . "${SKIP[@]}" ':(top,exclude)apps/web/public' ':(top,glob,exclude)scripts/*.test.ts' \
      ':(top,glob,exclude)apps/desktop/scripts/*-test.sh' ':(top,glob,exclude)apps/desktop/scripts/auto-update-apply-*-cases.sh' \
      | /usr/bin/tar -cJf "$SETUP_TAR" @- \
      || { rm -rf "$SRC_TMP"; die "could not make the first setup archive" 65; }
    [ "$(/usr/bin/tar -xOf "$SETUP_TAR" "$PREFIX/apps/web/public.sha256")" = "$WEB_FILES" ] \
      || { rm -rf "$SRC_TMP"; die "missing or different list of web files" 65; }
    SETUP_SHA="$(shasum -a 256 "$SETUP_TAR" | awk '{print $1}')"
    printf '%s  %s\n' "$SETUP_SHA" "$(basename "$SETUP_TAR")" > "$SETUP_TAR.sha256"
  fi
  rm -rf "$SRC_TMP"
  SRC_SHA="$(shasum -a 256 "$SRC_TAR" | awk '{print $1}')"
  printf '%s  %s\n' "$SRC_SHA" "$(basename "$SRC_TAR")" > "$SRC_TAR.sha256"
  say "source tarball $(basename "$SRC_TAR"): sha256 $SRC_SHA"
fi
BUILD_DIR="$OUT/work"
GIT_SHA="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
STAMP="$NOTARIZE $GIT_SHA $PUB_COMMIT $SRC_SHA $SETUP_SHA $(printf '%s' "$ID" | shasum -a 256)"
if [ "$NOTARIZE" = 0 ] || [ ! -f "$BUILD_DIR/signed" ] || [ "$(cat "$BUILD_DIR/signed")" != "$STAMP" ]; then
  rm -rf "$BUILD_DIR"
  mkdir -p "$BUILD_DIR"
  BUILD_ARGS=(--release --out "$BUILD_DIR" --no-checkout-stamp --hardened --bundle-tools --universal --also-arm64)
  say "building both apps (hardened runtime, signed by the identity in TALOS_RELEASE_SIGN_ID)"
  TALOS_SOURCE_COMMIT="$PUB_COMMIT" TALOS_SOURCE_SHA256="$SRC_SHA" TALOS_SETUP_SHA256="$SETUP_SHA" TALOS_SIGN_ID="$ID" TALOS_REQUIRE_SIGN_ID=1 bash "$HERE/scripts/build-app.sh" "${BUILD_ARGS[@]}"
  # the apps are made from this checkout: if it moved or changed meanwhile, nothing of the build may be found by a later run
  if [ "$NOTARIZE" = 1 ] && { [ "$(git -C "$REPO" rev-parse HEAD)" != "$GIT_SHA" ] || [ -n "$(git -C "$REPO" status --porcelain || echo unreadable)" ]; }; then
    rm -rf "$BUILD_DIR"
    die "the checkout moved or changed during the build"
  fi
  echo "$STAMP" >"$BUILD_DIR/signed.tmp"
  mv "$BUILD_DIR/signed.tmp" "$BUILD_DIR/signed"
fi

# install.sh compares these requirements on update and rollback. Both copies must also carry the same version and source.
designated() { codesign -d -r- "$1" 2>&1 | grep designated; }
UNIVERSAL="$BUILD_DIR/Talos.app"
THIN="$BUILD_DIR/arm64/Talos.app"
cmp -s "$UNIVERSAL/Contents/Info.plist" "$THIN/Contents/Info.plist" || die "the apps have different Info.plist files"
DR="$(designated "$UNIVERSAL")" || die "could not read the universal app's designated requirement"
[ "$DR" = "$(designated "$THIN")" ] || die "the apps have different signing requirements"

# Check both trees before submitting either one.
for APP in "$UNIVERSAL" "$THIN"; do
  bash "$HERE/scripts/path-leak-check.sh" "$APP" "$REPO" || die "the build carries paths of this Mac (see the line above); nothing was sent to Apple" 1
done

SUBMITS=() IMAGES=()
ARCHES=(arm64)
[ "$ARCH" != universal ] || ARCHES+=(universal)
for ARCH in "${ARCHES[@]}"; do
  APP="$UNIVERSAL"
  [ "$ARCH" != arm64 ] || APP="$THIN"
  say "checking the $ARCH app"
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
  else
    [ "$GOT_ARCHS" = arm64 ] || die "expected only arm64 in the smaller build ($GOT_ARCHS)"
  fi

  # The bundled tools: each signed with this identity's team under the hardened runtime (notarization refuses unsigned nested code),
  # bun with its engine's entitlements and tmux without any, a licence text for each, and no library outside the system in tmux.
  [ -z "$PUB_COMMIT" ] || [ "$(/usr/libexec/PlistBuddy -c 'Print :TalosSourceCommit' "$APP/Contents/Info.plist" 2>/dev/null)" = "$PUB_COMMIT" ] || die "the build does not carry the public commit it was asked to pin (TalosSourceCommit)"
  [ -z "$SRC_SHA" ] || [ "$(/usr/libexec/PlistBuddy -c 'Print :TalosSourceSHA256' "$APP/Contents/Info.plist" 2>/dev/null)" = "$SRC_SHA" ] || die "the build does not carry the source tarball's sha256 (TalosSourceSHA256)"
  if [ -n "$SETUP_SHA" ]; then
    [ "$(/usr/libexec/PlistBuddy -c 'Print :TalosSetupSHA256' "$APP/Contents/Info.plist" 2>/dev/null)" = "$SETUP_SHA" ] || die "wrong first setup checksum"
    (cd "$APP/Contents/Resources/server/web" && printf '%s\n' "$WEB_FILES" | shasum -a 256 -c - >/dev/null) || die "the bundled web files differ from the snapshot"
  fi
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
  # The server's database modules: codesign does not count programs in Resources as nested code, so each is asked by itself, as above.
  for arch in arm64 x64; do
    T="$APP/Contents/Resources/server/node_modules/better-sqlite3/prebuilds/darwin-$arch.node"
    if [ "$arch" = x64 ] && [ "$ARCH" != universal ]; then [ ! -e "$T" ] || die "the smaller build has the database module for Intel"; continue; fi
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
  if [ "$NOTARIZE" = 1 ]; then
    SUBMIT="$BUILD_DIR/$ARCH.zip"
    if [ ! -f "$SUBMIT" ]; then
      rm -f "$SUBMIT.tmp"
      ditto -c -k --keepParent "$APP" "$SUBMIT.tmp"
      mv "$SUBMIT.tmp" "$SUBMIT"
    fi
    SUBMITS+=("$SUBMIT")
  fi
done
if [ "$NOTARIZE" = 1 ]; then
  bash "$HERE/scripts/release-notarize.sh" "$OUT/notary" build "${SUBMITS[@]}"
fi
for ARCH in "${ARCHES[@]}"; do
  BASE="Talos-$VERSION-$ARCH"
  [ "$NOTARIZE" = 1 ] || BASE="$BASE-UNNOTARIZED"
  DMG="$BUILD_DIR/$BASE.dmg"
  APP="$UNIVERSAL"
  [ "$ARCH" != arm64 ] || APP="$THIN"
  STAPLED=false
  if [ "$NOTARIZE" = 1 ]; then
    # Stapling mutates its input. A retry always starts with the bytes Apple approved.
    rm -rf "$BUILD_DIR/stapled"
    ditto -x -k "$BUILD_DIR/$ARCH.zip" "$BUILD_DIR/stapled"
    APP="$BUILD_DIR/stapled/Talos.app"
    xcrun stapler staple "$APP" || die "stapler could not staple the ticket to the app"
    xcrun stapler validate "$APP" || die "the stapled ticket does not validate"
    STAPLED=true
    # What a Mac that downloads it will ask: Gatekeeper must accept it as notarized Developer ID.
    ASSESS="$(spctl --assess --type execute --verbose=2 "$APP" 2>&1)" || die "Gatekeeper refuses the notarized build: $ASSESS"
    case "$ASSESS" in *"source=Notarized Developer ID"*) ;; *) die "Gatekeeper accepted the build but not as notarized Developer ID: $ASSESS" ;; esac
    codesign --verify --strict --deep "$APP" || die "the app no longer verifies after stapling"
  fi

  if [ "$ARCH" = universal ]; then
    ZIP="$OUT/$BASE.zip"
    rm -f "$ZIP" "$ZIP.sha256" "$OUT/$BASE.manifest.json"
    ditto -c -k --zlibCompressionLevel 9 --keepParent "$APP" "$ZIP"
    SHA="$(shasum -a 256 "$ZIP" | awk '{print $1}')"
    printf '%s  %s\n' "$SHA" "$(basename "$ZIP")" > "$ZIP.sha256"
  fi
  # Both images mount under the same Finder volume name. Make them one at a time, then submit both.
  if [ ! -f "$DMG" ]; then
    say "making the disk image"
    bash "$HERE/scripts/make-dmg.sh" "$APP" "$BUILD_DIR/pending.dmg" "$ID" || die "could not make the disk image (see the line above)"
    mv "$BUILD_DIR/pending.dmg" "$DMG"
  fi
  IMAGES+=("$DMG")
done
if [ "$NOTARIZE" = 1 ]; then
  bash "$HERE/scripts/release-notarize.sh" "$OUT/notary" disk-image "${IMAGES[@]}"
fi
for image in "${IMAGES[@]}"; do
  DMG="$OUT/${image##*/}"
  rm -f "$DMG" "$DMG.sha256"
  cp "$image" "$DMG"
  if [ "$NOTARIZE" = 1 ]; then
    xcrun stapler staple "$DMG" || die "stapler could not staple the ticket to the disk image"
    xcrun stapler validate "$DMG" || die "the disk image's stapled ticket does not validate"
    ASSESS="$(spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG" 2>&1)" || die "Gatekeeper refuses the disk image: $ASSESS"
    case "$ASSESS" in *"source=Notarized Developer ID"*) ;; *) die "Gatekeeper accepted the disk image but not as notarized Developer ID: $ASSESS" ;; esac
  fi
  DMGSHA="$(shasum -a 256 "$DMG" | awk '{print $1}')"
  printf '%s  %s\n' "$DMGSHA" "$(basename "$DMG")" > "$DMG.sha256"
  say "image:    $DMG"
  if [ "$image" = "${IMAGES[0]}" ]; then
    ARM_DMG="$(basename "$DMG")"
    ARM_SHA="$DMGSHA"
  fi
done
if [ "$ARCH" = arm64 ]; then rm -rf "$BUILD_DIR"; exit 0; fi
NOTARIZED="$([ "$NOTARIZE" = 1 ] && echo true || echo false)"
M_VERSION="$VERSION" M_BUILD="$BUILD_NUM" M_SHA="$GIT_SHA" M_ZIP="$(basename "$ZIP")" M_ZIPSHA="$SHA" M_DMG="$(basename "$DMG")" M_DMGSHA="$DMGSHA" M_ARCH="$ARCH" \
M_ARM_DMG="$ARM_DMG" M_ARM_SHA="$ARM_SHA" M_ARCHS="$GOT_ARCHS" M_TEAM="$TEAM" M_NOTARIZED="$NOTARIZED" M_STAPLED="$STAPLED" node -e '
const e = process.env
const m = {
  app: "Talos.app", bundle_id: "app.talos.desktop", version: e.M_VERSION, build: e.M_BUILD, git_sha: e.M_SHA, source_sha: e.M_SHA,
  zip: e.M_ZIP, sha256: e.M_ZIPSHA, dmg: e.M_DMG, dmg_sha256: e.M_DMGSHA, arch: e.M_ARCH, slices: e.M_ARCHS.split(/\s+/).filter(Boolean), team_id: e.M_TEAM,
  arm64_dmg: e.M_ARM_DMG, arm64_dmg_sha256: e.M_ARM_SHA,
  hardened_runtime: true, notarized: e.M_NOTARIZED === "true", stapled: e.M_STAPLED === "true",
  built_at: new Date().toISOString(),
}
process.stdout.write(JSON.stringify(m, null, 2) + "\n")' > "$OUT/$BASE.manifest.json"
rm -rf "$BUILD_DIR"
say "zip:      $ZIP"
say "sha256:   $SHA"
say "manifest: $OUT/$BASE.manifest.json"
say "team:     $TEAM ($GOT_ARCHS; notarized: $NOTARIZED)"
say "install on another Mac, from its own clone: bash apps/desktop/scripts/install.sh --from-release <https url of the zip> --sha256 $SHA --team $TEAM"
