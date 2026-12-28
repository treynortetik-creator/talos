#!/usr/bin/env bash
# Puts the pinned tools a prebuilt Talos needs on a clean Mac next to the app: bun (MIT) and tmux (ISC, with libevent, BSD-3,
# linked in statically) into <out>/bin, a relocatable python (python-build-standalone, PSF licence; no pip, no ensurepip, an
# EXTERNALLY-MANAGED marker, every module already compiled) as the tree <out>/python, Anthropic's Claude Code installer script (pinned bytes) as <out>/claude-install.sh, and their licenses into <out>/licenses. build-app.sh calls it before it signs.
#   bundle-tools.sh --out DIR [--arch universal|arm64]
# Every download is checked against the sha256 pinned below before anything is unpacked; a mismatch stops the script (exit 9) and
# leaves nothing in DIR. The pins are bun's own published SHASUMS256.txt for the release (bun) and the sha256 of the release
# tarballs as downloaded for the pinned versions (tmux, libevent: their projects publish no checksum list; compare with
# the signature files next to the tarballs when bumping).
# Env: TALOS_TOOLS_CACHE (downloads; default apps/desktop/.build/tools-cache), TALOS_TOOLS_MIRROR (a folder that holds the files
# by name instead of the network: tests), TALOS_TOOLS_ONLY=bun|tmux|claude (tests).
# tmux is built here from source (about two minutes, once per version: the result is cached beside the downloads) against a static
# libevent and the system's ncurses, so the binary needs nothing from the Mac but system libraries; no Homebrew or conda is used.
# The result carries no path of this Mac (the compiler maps the build folder away and the symbols are stripped).
# Exit codes: 0 done; 9 a download did not match its pin; 1 a step failed; 64 bad arguments.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"

BUN_VERSION=1.4.4
BUN_SHA_ARM64=c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510
BUN_SHA_X64=50a3491f73abc2fe81673171a85762d3bc2cc1680ccecadd983de99adf77977e
TMUX_VERSION=3.8
TMUX_SHA=e79c699c7e949dccd0a4a125e17b8d1261e311b16979dbc8eb34542f3966d82e
UTF8PROC_VERSION=2.12.0
UTF8PROC_SHA=f564011d38b2888d583d510b08e69ffa15aa117155db1b9b49ef1dfe1fa25111
LIBEVENT_VERSION=2.1.13-stable
LIBEVENT_SHA=f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c
BUN_URL="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION"
TMUX_URL="https://github.com/tmux/tmux/releases/download/$TMUX_VERSION/tmux-$TMUX_VERSION.tar.gz"
UTF8PROC_URL="https://github.com/JuliaStrings/utf8proc/archive/refs/tags/v$UTF8PROC_VERSION.tar.gz"
# python-build-standalone (astral-sh), the install_only builds. The sha256 values are the release's own SHA256SUMS lines. A Mac with no
# developer tools has only Apple's python3 stub, which opens the install dialog, so the app ships its own (the app copies this tree to
# <Talos home>/python on first run: DesktopCore BundledPython). Inside the app the tree lies in Contents/Resources: codesign
# refuses plain files in Contents/Helpers.
PY_VERSION=3.12.16
PBS_TAG=20261110
PY_SHA_ARM64=e956e60bc9465d577ef8062059aa05cd3a2665b4b8678a2ed24e432368330b8f
PY_SHA_X64=83f2922437e6d546d0fcdb8c11f150a8e52787e8d9ea8651b1974e20908eb1bc
PY_URL="https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_TAG"
CLAUDE_INSTALL_SHA=2c5506d110560bf618bbe88f678f2c2a0047c86a9c6585fc84976120b1de0b44   # the same pin as ClaudeInstaller.swift
CLAUDE_INSTALL_URL="https://claude.ai/install.sh"
LIBEVENT_URL="https://github.com/libevent/libevent/releases/download/release-$LIBEVENT_VERSION/libevent-$LIBEVENT_VERSION.tar.gz"

OUT="" ARCH=universal
while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || { echo "bundle-tools: --out needs a folder" >&2; exit 64; }; OUT="$2"; shift 2 ;;
    --arch) [ $# -ge 2 ] || exit 64; case "$2" in universal|arm64) ARCH="$2" ;; *) echo "bundle-tools: --arch is universal or arm64" >&2; exit 64 ;; esac; shift 2 ;;
    *) echo "bundle-tools: unknown argument $1" >&2; exit 64 ;;
  esac
done
[ -n "$OUT" ] || { echo "bundle-tools: --out DIR is required" >&2; exit 64; }
CACHE="${TALOS_TOOLS_CACHE:-$HERE/.build/tools-cache}"
mkdir -p "$CACHE"
die() { echo "bundle-tools: $*" >&2; exit "${2:-1}"; }
sha_of() { /usr/bin/shasum -a 256 "$1" | awk '{print $1}'; }

# fetch NAME URL SHA: into the cache, checked. A cached file that does not match is fetched again, never trusted.
fetch() {
  local name="$1" url="$2" want="$3" dest="$CACHE/$1"
  if [ -f "$dest" ] && [ "$(sha_of "$dest")" = "$want" ]; then return 0; fi
  rm -f "$dest.part"
  if [ -n "${TALOS_TOOLS_MIRROR:-}" ]; then cp "$TALOS_TOOLS_MIRROR/$name" "$dest.part" || die "$name is not in the mirror" 1
  else /usr/bin/curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --max-time 600 -o "$dest.part" "$url" || { rm -f "$dest.part"; die "could not download $url" 1; }; fi
  if [ "$(sha_of "$dest.part")" != "$want" ]; then
    rm -f "$dest.part"
    die "$name does not match its pinned sha256 ($want); refusing it. Nothing was bundled." 9
  fi
  mv "$dest.part" "$dest"
}

want_tool() { [ -z "${TALOS_TOOLS_ONLY:-}" ] || [ "$TALOS_TOOLS_ONLY" = "$1" ]; }
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/talos-tools-XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/bin" "$STAGE/licenses"

# ---- bun: the release's own zips, one per architecture, joined for a universal app
if want_tool bun; then
  fetch "bun-darwin-aarch64-$BUN_VERSION.zip" "$BUN_URL/bun-darwin-aarch64.zip" "$BUN_SHA_ARM64"
  /usr/bin/unzip -q -o "$CACHE/bun-darwin-aarch64-$BUN_VERSION.zip" -d "$STAGE/bun-arm64"
  if [ "$ARCH" = universal ]; then
    fetch "bun-darwin-x64-$BUN_VERSION.zip" "$BUN_URL/bun-darwin-x64.zip" "$BUN_SHA_X64"
    /usr/bin/unzip -q -o "$CACHE/bun-darwin-x64-$BUN_VERSION.zip" -d "$STAGE/bun-x64"
    /usr/bin/lipo -create "$STAGE/bun-arm64/bun-darwin-aarch64/bun" "$STAGE/bun-x64/bun-darwin-x64/bun" -output "$STAGE/bin/bun"
  else
    cp "$STAGE/bun-arm64/bun-darwin-aarch64/bun" "$STAGE/bin/bun"
  fi
  chmod 0755 "$STAGE/bin/bun"
  { echo "bun $BUN_VERSION (https://github.com/oven-sh/bun)"; echo; cat <<'MIT'
MIT License

Copyright (c) Oven.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
MIT
  } > "$STAGE/licenses/bun.txt"
fi

# ---- Claude Code's installer script: the exact pinned bytes, shipped inside the app (nothing is downloaded at install time)
if want_tool claude; then
  fetch "claude-install-$CLAUDE_INSTALL_SHA.sh" "$CLAUDE_INSTALL_URL" "$CLAUDE_INSTALL_SHA"
  cp "$CACHE/claude-install-$CLAUDE_INSTALL_SHA.sh" "$STAGE/claude-install.sh"
fi

# ---- python: the install_only build, one per architecture, joined (file by file, lipo) for a universal app. No pip, no ensurepip,
# no tests, no tkinter or IDLE; EXTERNALLY-MANAGED (PEP 668) so a stray `pip install` refuses by itself.
if want_tool python; then
  PYM="${PY_VERSION%.*}"   # 3.12
  py_name() { echo "cpython-$PY_VERSION+$PBS_TAG-$1-apple-darwin-install_only.tar.gz"; }
  fetch "$(py_name aarch64)" "$PY_URL/$(py_name aarch64)" "$PY_SHA_ARM64"
  mkdir -p "$STAGE/py-arm64"; /usr/bin/tar -xzf "$CACHE/$(py_name aarch64)" -C "$STAGE/py-arm64"
  if [ "$ARCH" = universal ]; then
    fetch "$(py_name x86_64)" "$PY_URL/$(py_name x86_64)" "$PY_SHA_X64"
    mkdir -p "$STAGE/py-x64"; /usr/bin/tar -xzf "$CACHE/$(py_name x86_64)" -C "$STAGE/py-x64"
    # every Mach-O of the arm64 tree is joined with its x86_64 twin; any file without a twin is a different build: refuse
    while IFS= read -r -d '' f; do
      rel="${f#"$STAGE/py-arm64/python/"}"
      case "$(/usr/bin/file -b -h "$f" | head -1)" in Mach-O*) ;; *) continue ;; esac
      [ -f "$STAGE/py-x64/python/$rel" ] || die "the x86_64 python has no $rel"
      /usr/bin/lipo -create "$f" "$STAGE/py-x64/python/$rel" -output "$f.joined" && mv "$f.joined" "$f" || die "could not join $rel"
    done < <(find "$STAGE/py-arm64/python" -type f -print0)
  fi
  PYT="$STAGE/py-arm64/python"
  [ -x "$PYT/bin/python3" ] || die "the python build has no bin/python3"
  # no pip, no ensurepip (nor its wheels), no setuptools; no tests, IDLE, tkinter, turtle demo, docs, headers
  rm -rf "$PYT/lib/python$PYM/ensurepip" "$PYT"/lib/python$PYM/site-packages/pip* "$PYT"/lib/python$PYM/site-packages/setuptools* \
    "$PYT"/lib/python$PYM/site-packages/_distutils_hack "$PYT"/lib/python$PYM/site-packages/distutils-precedence.pth "$PYT"/lib/python$PYM/site-packages/pkg_resources \
    "$PYT/bin/pip" "$PYT/bin/pip3" "$PYT/bin/pip$PYM" "$PYT/bin/idle3" "$PYT/bin/idle$PYM" "$PYT/bin/pydoc3" "$PYT/bin/pydoc$PYM" \
    "$PYT/lib/python$PYM/test" "$PYT/lib/python$PYM/idlelib" "$PYT/lib/python$PYM/tkinter" "$PYT/lib/python$PYM/turtledemo" \
    "$PYT/lib/python$PYM/turtle.py" "$PYT/lib/python$PYM/lib2to3" "$PYT"/lib/python$PYM/lib-dynload/_tkinter* \
    "$PYT/lib/python$PYM/config-$PYM-darwin" "$PYT/include" "$PYT/share" "$PYT/lib/pkgconfig" "$PYT"/lib/tcl* "$PYT"/lib/tk* "$PYT"/lib/itcl* \
    "$PYT"/lib/libtcl* "$PYT"/lib/libtk* "$PYT"/lib/thread* "$PYT"/lib/libpython*.a "$PYT"/lib/libpython*.dylib \
    "$PYT"/bin/2to3* "$PYT"/bin/python3*-config \
    "$PYT"/lib/python$PYM/lib-dynload/_crypt* "$PYT"/lib/python$PYM/lib-dynload/_dbm*
  find "$PYT" -name __pycache__ -type d -prune -exec rm -rf {} + 2>/dev/null || true
  find "$PYT/lib/python$PYM" -type d \( -name tests -o -name test \) -prune -exec rm -rf {} + 2>/dev/null || true
  # The interpreter is the only program in the tree. Under the hardened runtime it loads a library only from its own team, and an ad hoc
  # build has none, so a loadable module could not be imported there; the two this build had (crypt, ndbm) are not used by Talos.
  LOADABLE="$(find "$PYT" -name '*.so' -o -name '*.dylib')"
  [ -z "$LOADABLE" ] || die "the python tree has loadable libraries, which an ad hoc signed build cannot load: $LOADABLE"
  if find -E "$PYT" -iregex '.*/(pip|pip[0-9.]*|pip-[^/]*|ensurepip|setuptools[^/]*)' | grep -q .; then die "pip, setuptools or ensurepip is still in the python tree"; fi
  # agent-bin: what an agent's python3, pip3, git, make, cc ... are (BundledPython.apply puts it first on PATH, and env.sh there again in every
  # command of a session). One refusal text, for it and for pip.
  REFUSAL="$HERE/Resources/python-agent/refusal.txt"
  mkdir -p "$PYT/agent-bin"
  install -m 0755 "$HERE/Resources/python-agent/python3" "$PYT/agent-bin/python3"
  install -m 0755 "$HERE/Resources/python-agent/git" "$PYT/agent-bin/git"
  install -m 0644 "$REFUSAL" "$PYT/agent-bin/refusal.txt"
  install -m 0644 "$HERE/Resources/python-agent/env.sh" "$PYT/agent-bin/env.sh"
  while read -r t; do ln -s git "$PYT/agent-bin/$t"; done < "$HERE/Resources/python-agent/names.txt"
  for t in python pip pip3; do ln -s python3 "$PYT/agent-bin/$t"; done
  ln -s python3 "$PYT/agent-bin/python$PYM"
  printf '[externally-managed]\nError=%s\n %s\n' "$(sed -n 1p "$REFUSAL")" "$(sed -n 2p "$REFUSAL")" > "$PYT/lib/python$PYM/EXTERNALLY-MANAGED"
  chmod -R go-w "$PYT"
  # the tree must start: with no site, no user site and no environment
  "$PYT/bin/python3" -I -B -c 'import sys, ssl, sqlite3, json, hashlib, zlib, ctypes' >/dev/null || die "the bundled python does not run"
  echo "$PY_VERSION" > "$PYT/.talos-python-version"
  # every module is compiled now: the tree ships inside the signed app, where a .pyc written at run time would break the signature.
  # unchecked-hash: the .pyc is taken as it is, whatever the times of the files say after a copy. -s/-p keep the build folder out of it.
  "$PYT/bin/python3" -I -B -m compileall -q -f -j 0 --invalidation-mode unchecked-hash -s "$PYT" -p python "$PYT/lib" >"$STAGE/compileall.log" 2>&1 \
    || { tail -20 "$STAGE/compileall.log" >&2; die "the python modules did not compile"; }
  # a link to something removed above would make codesign refuse the whole app, with a message that names no file
  DEAD="$(find -L "$PYT" -type l -print)"
  [ -z "$DEAD" ] || die "dead links in the python tree: $DEAD"
  mv "$PYT" "$STAGE/python"
  rm -rf "$STAGE/py-arm64" "$STAGE/py-x64"
  # the licences the build ships: CPython's own, read from the tree, and those of the libraries linked into it, which the install_only
  # archive does not carry. They are kept in the repo for one release; another PBS_TAG needs them taken again.
  LIBS="$HERE/Resources/licenses/python-libraries.txt"
  grep -qF "release $PBS_TAG, CPython $PY_VERSION." "$LIBS" || die "$LIBS is not for this python release"
  { echo "python $PY_VERSION, python-build-standalone $PBS_TAG (https://github.com/astral-sh/python-build-standalone)"; echo
    for l in "$STAGE"/python/lib/python$PYM/LICENSE.txt "$STAGE"/python/licenses/*; do [ -f "$l" ] && { printf '\n----- %s\n' "$(basename "$l")"; cat "$l"; }; done
    printf '\n'; cat "$LIBS"; } > "$STAGE/licenses/python.txt"
fi

# ---- tmux: from source, libevent static, system ncurses
if want_tool tmux; then
  BUILT="$CACHE/tmux-$TMUX_VERSION-libevent-$LIBEVENT_VERSION-utf8proc-$UTF8PROC_VERSION-r2-$ARCH"
  if [ ! -x "$BUILT/tmux" ]; then
    fetch "tmux-$TMUX_VERSION.tar.gz" "$TMUX_URL" "$TMUX_SHA"
    fetch "libevent-$LIBEVENT_VERSION.tar.gz" "$LIBEVENT_URL" "$LIBEVENT_SHA"
    fetch "utf8proc-$UTF8PROC_VERSION.tar.gz" "$UTF8PROC_URL" "$UTF8PROC_SHA"
    SRC="$STAGE/src"; mkdir -p "$SRC" "$STAGE/prefix"
    /usr/bin/tar -xzf "$CACHE/libevent-$LIBEVENT_VERSION.tar.gz" -C "$SRC"
    /usr/bin/tar -xzf "$CACHE/tmux-$TMUX_VERSION.tar.gz" -C "$SRC"
    /usr/bin/tar -xzf "$CACHE/utf8proc-$UTF8PROC_VERSION.tar.gz" -C "$SRC"
    ARCHFLAGS="-arch arm64"; [ "$ARCH" = universal ] && ARCHFLAGS="-arch arm64 -arch x86_64"
    MAP="-ffile-prefix-map=$SRC=/src -ffile-prefix-map=$STAGE=/build"
    # a clean PATH: no Homebrew pkg-config, compilers or libraries may leak into what ships
    export MACOSX_DEPLOYMENT_TARGET=14.0 PATH=/usr/bin:/bin:/usr/sbin:/sbin
    unset PKG_CONFIG_PATH LIBRARY_PATH CPATH C_INCLUDE_PATH CFLAGS LDFLAGS CPPFLAGS
    # ac_cv_func_pipe2=no: the newest SDK declares pipe2 (macOS 27), libevent's configure finds it and calls it without asking whether it
    # exists at run time. On an older Mac the weakly linked symbol is null and event_init jumps to address 0: tmux crashed on every start (#1435).
    ( cd "$SRC/libevent-$LIBEVENT_VERSION" \
      && ac_cv_func_pipe2=no CFLAGS="$ARCHFLAGS $MAP -O2" ./configure --prefix="$STAGE/prefix" --disable-shared --enable-static --disable-openssl --disable-samples \
           --disable-libevent-regress --disable-dependency-tracking >"$STAGE/libevent.log" 2>&1 \
      && make -j4 >>"$STAGE/libevent.log" 2>&1 && make install >>"$STAGE/libevent.log" 2>&1 ) || { tail -20 "$STAGE/libevent.log" >&2; die "libevent did not build"; }
    ( cd "$SRC/utf8proc-$UTF8PROC_VERSION" \
      && make libutf8proc.a CFLAGS="$ARCHFLAGS $MAP -O2 -DUTF8PROC_STATIC" >"$STAGE/utf8proc.log" 2>&1 \
      && mkdir -p "$STAGE/prefix/include" "$STAGE/prefix/lib" && cp utf8proc.h "$STAGE/prefix/include/" && cp libutf8proc.a "$STAGE/prefix/lib/" ) \
      || { tail -20 "$STAGE/utf8proc.log" >&2; die "utf8proc did not build"; }
    ( cd "$SRC/tmux-$TMUX_VERSION" \
      && CFLAGS="$ARCHFLAGS $MAP -O2" LDFLAGS="$ARCHFLAGS" \
         LIBEVENT_CFLAGS="-I$STAGE/prefix/include" LIBEVENT_LIBS="$STAGE/prefix/lib/libevent_core.a" \
         LIBUTF8PROC_CFLAGS="-I$STAGE/prefix/include -DUTF8PROC_STATIC" LIBUTF8PROC_LIBS="$STAGE/prefix/lib/libutf8proc.a" \
         ./configure --disable-dependency-tracking --enable-utf8proc --disable-jemalloc >"$STAGE/tmux.log" 2>&1 \
      && make -j4 >>"$STAGE/tmux.log" 2>&1 ) || { tail -20 "$STAGE/tmux.log" >&2; die "tmux did not build"; }
    mkdir -p "$BUILT.tmp"; cp "$SRC/tmux-$TMUX_VERSION/tmux" "$BUILT.tmp/tmux"
    # the projects' own licence texts, shipped beside the binary they are linked into
    { echo "tmux $TMUX_VERSION"; cat "$SRC/tmux-$TMUX_VERSION/COPYING"
      printf '\n\n-----\nlibevent %s (linked statically into tmux)\n' "$LIBEVENT_VERSION"; cat "$SRC/libevent-$LIBEVENT_VERSION/LICENSE"
      printf '\n\n-----\nutf8proc %s (linked statically into tmux)\n' "$UTF8PROC_VERSION"; cat "$SRC/utf8proc-$UTF8PROC_VERSION/LICENSE.md"; } > "$BUILT.tmp/licenses.txt"
    /usr/bin/strip -x "$BUILT.tmp/tmux"
    rm -rf "$BUILT"; mv "$BUILT.tmp" "$BUILT"
  fi
  # only system libraries may be named by the binary
  BAD="$(/usr/bin/otool -L "$BUILT/tmux" | grep -E '^[[:space:]]' | awk '{print $1}' | grep -vE '^(/usr/lib/|/System/)' || true)"
  [ -z "$BAD" ] || die "the tmux build depends on a library outside the system: $BAD"
  # no symbol that only a newer macOS has: a weak import is null on an older Mac and a call through it is a crash (#1435)
  bash "$HERE/scripts/weak-imports-check.sh" "$BUILT/tmux" || die "the tmux build weakly links a symbol an older macOS lacks (see above)"
  # and it must really run: start a server on a private socket, make a session, stop it (never the owner's socket)
  bash "$HERE/scripts/tmux-probe.sh" "$BUILT/tmux" || die "the tmux build crashes or fails when it starts (see above)"
  cp "$BUILT/tmux" "$STAGE/bin/tmux"; chmod 0755 "$STAGE/bin/tmux"
  cp "$BUILT/licenses.txt" "$STAGE/licenses/tmux.txt"
fi

rm -rf "$OUT"
mkdir -p "$(dirname "$OUT")"
mv "$STAGE" "$OUT"
rm -rf "$OUT/src" "$OUT/prefix" "$OUT"/bun-* "$OUT"/*.log "$OUT"/py-*
trap - EXIT
echo "bundle-tools: bun $BUN_VERSION, tmux $TMUX_VERSION and python $PY_VERSION ($ARCH) are in $OUT"
