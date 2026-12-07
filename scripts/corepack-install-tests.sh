#!/usr/bin/env bash
# The installer's core tests (root-install, install-bughunt, uninstall-bughunt) once more, with a corepack pnpm first on PATH.
# A Mac set up by SETUP.md has `corepack enable pnpm` done, so the pnpm an installer meets is corepack's, which downloads pnpm
# into HOME when it is asked its version. A harness fault that only that pnpm shows reached main (KIT-8, red at 05676ca3: the
# test harness's pnpm stand-in hid the corepack link install.sh recognises it by; no CI machine had such a pnpm, and a
# Homebrew one passes). The shims go in a temp folder of this run, put first on PATH for the one Vitest run: the machine's real
# corepack setup and PATH are never touched, and the folder is removed on every way out.
# No corepack, and none to bootstrap, is a failure ("corepack missing"), never a skip. Used by scripts/gate.sh (the corepack-install step of the plan) and
# CI's check job (`pnpm test:corepack-install`). Usage: scripts/corepack-install-tests.sh [extra vitest arguments]
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
# A runner whose Node ships without corepack (recent Node versions stopped bundling it) gets one installed here, once, into a
# cache folder this script owns, outside the repo: TALOS_COREPACK_DIR, else ${XDG_CACHE_HOME:-$HOME/.cache}/talos-app/corepack-<pin>.
# The version is pinned (not "latest"); the npm used is the one next to the node on PATH; a cache already at the pin is reused
# without calling npm. The machine's global node, npm and corepack setup and PATH stay as they are: the cache's bin folder is put
# first on PATH for the one Vitest run only. A failed bootstrap (no npm, no network) is a failure with its reason, never a skip.
COREPACK_PIN="0.37.0"
corepack_bin="corepack"
cp_path="$PATH"
if ! command -v corepack >/dev/null 2>&1; then
  cp_dir="${TALOS_COREPACK_DIR:-${XDG_CACHE_HOME:-${HOME:-/nonexistent}/.cache}/talos-app/corepack-$COREPACK_PIN}"
  if [ "$("$cp_dir/bin/corepack" --version 2>/dev/null)" != "$COREPACK_PIN" ]; then
    command -v npm >/dev/null 2>&1 || {
      echo "corepack missing, and the bootstrap failed: no npm on PATH to install corepack@$COREPACK_PIN into $cp_dir" >&2
      exit 1
    }
    npm install -g --prefix "$cp_dir" "corepack@$COREPACK_PIN" >&2 || {
      echo "corepack missing, and the bootstrap failed: npm install -g --prefix $cp_dir corepack@$COREPACK_PIN exited non-zero (no network?)" >&2
      exit 1
    }
    [ "$("$cp_dir/bin/corepack" --version 2>/dev/null)" = "$COREPACK_PIN" ] || {
      echo "corepack missing, and the bootstrap failed: $cp_dir/bin/corepack is not version $COREPACK_PIN after the install" >&2
      exit 1
    }
  fi
  corepack_bin="$cp_dir/bin/corepack"
  cp_path="$cp_dir/bin:$PATH"
  echo "corepack: using $corepack_bin ($COREPACK_PIN)" >&2
fi
[ -x node_modules/.bin/vitest ] || {
  echo "no node_modules/.bin/vitest: run pnpm install" >&2
  exit 1
}
shims="$(mktemp -d "${TMPDIR:-/tmp}/pnpm-shims.XXXXXX")" || {
  echo "no temp folder for the corepack shims" >&2
  exit 1
}
trap 'rm -rf "$shims"' EXIT
PATH="$cp_path" "$corepack_bin" enable --install-directory "$shims" pnpm || {
  echo "corepack enable --install-directory failed: no corepack pnpm to test with" >&2
  exit 1
}
[ -e "$shims/pnpm" ] || {
  echo "corepack made no pnpm shim in $shims" >&2
  exit 1
}
# the shim must really be corepack's (the harness and install.sh know a corepack pnpm by where its link ends): or this run proves nothing
real="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$shims/pnpm")" || real=""
case "$real" in
  *corepack*) ;;
  *)
    echo "the pnpm shim ${real:-$shims/pnpm} is not corepack's (its real path has no 'corepack'): the variant would test nothing" >&2
    exit 1
    ;;
esac
# vitest itself, not pnpm: a corepack pnpm would be asked to download itself just to start it
PATH="$shims:$cp_path" node_modules/.bin/vitest run --project scripts \
  scripts/root-install.test.ts scripts/install-bughunt.test.ts scripts/uninstall-bughunt.test.ts "$@"
