#!/usr/bin/env bash
# The last steps of the Mac app's own update, run by the app's `AutoUpdater` from a copy of this file (the checkout it moves may hold
# the original). Three moving modes (and a fourth that moves nothing, --preflight), so the app can look at the sessions again between moving the checkout and quitting itself:
#   --prepare           moves the checkout to the release's commit and installs its packages; the app waits for it
#   --swap              runs the release's install.sh, waits for the new app's healthy report, and goes back when there is none
#   --swap ... --resume the guard (AutoUpdaterGuard.swift): the same swap, cut short; nothing is installed again
#   --restore           puts the checkout back
#   --preflight         only the checks; moves nothing
#   --prepare-archive, --swap --archive [--resume], --restore --archive, --preflight --archive, --cleanup --archive: the same with a
#                       sha256-pinned source tarball instead of git (auto-update-apply-archive.sh), run as /bin/bash -p, with a clean
#                       environment and tools from TOOL_DIRS only
# Every argument, answer, reason and exit code, and why each check is there: docs/auto-update-apply.md. Change both together.
# In short: 0 done; 20 refused, nothing moved; 21 failed after the checkout moved; 22 rolled back or rollback_failed; 64 bad arguments.
# The checkout is a folder an agent can write to, so every git call here runs hardened (g below).
# An archive mode must run privileged (bash -p): with the user id unchanged, bash then ignores the caller's exported functions (BASH_FUNC_*),
# BASH_ENV, ENV, SHELLOPTS and BASHOPTS for itself (PS4, CDPATH and GLOBIGNORE are still imported: the clean re-exec below drops them before
# anything uses them, and the exported functions are dropped from the environment of every child the same way). Decided with keywords
# only (for, case: an imported function can not replace them) before any other command runs. The app starts these modes as `/bin/bash -p <script> --prepare-archive ...`.
ARCHIVE_ARGS=0
for a in "$@"; do
  case "$a" in
    --prepare-archive|--archive)
      case $- in *p*) ;; *) echo "auto-update-apply: the archive modes must be run as: /bin/bash -p auto-update-apply.sh ..." >&2; exit 64 ;; esac
      ARCHIVE_ARGS=1; break ;;
  esac
done
set -uo pipefail
# The folders every system tool comes from, the ONE list (tool() below resolves each command to a full path in them, and the PATH of the archive
# modes and of every child they start is exactly these folders): never the PATH the app passes (a login shell's PATH may start with folders anyone
# can write to). Nothing overrides it at run time (no environment variable is read for it); the test runs a copy of the script with this one line
# rewritten.
TOOL_DIRS="/usr/bin /bin /usr/sbin /sbin"
TOOL_PATH="${TOOL_DIRS// /:}"
# The archive modes start over with a CLEAN environment: the script runs itself again through `/usr/bin/env -i` with only the variables below,
# told by its first argument, --env-cleaned (why, and what is passed: docs/auto-update-apply.md).
if [ "$ARCHIVE_ARGS" = 1 ] && [ "${1:-}" != --env-cleaned ]; then
  clean=(PATH="$TOOL_PATH" LC_ALL=C LANG=C)
  for v in HOME USER LOGNAME TALOS_JS_RUNTIME TALOS_PYTHON TALOS_APP_HOME TALOS_APPLY_MAX_BYTES TALOS_APPLY_MAX_ENTRIES HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy TALOS_MAC_PROXY; do
    [ -z "${!v+x}" ] || clean+=("$v=${!v}")
  done
  exec /usr/bin/env -i "${clean[@]}" "$BASH" -p "$0" --env-cleaned "$@"
fi
if [ "$ARCHIVE_ARGS" = 1 ]; then
  # --env-cleaned is not taken on trust: this run's environment must be exactly the kept list (plus what bash itself adds) and PATH the system folders
  extra="$(/usr/bin/env | /usr/bin/grep -vE '^(PATH|LC_ALL|LANG|HOME|USER|LOGNAME|TALOS_JS_RUNTIME|TALOS_PYTHON|TALOS_APP_HOME|TALOS_MAC_PROXY|TALOS_APPLY_MAX_(BYTES|ENTRIES)|(HTTP|HTTPS|NO)_PROXY|(http|https|no)_proxy|PWD|SHLVL|_|OLDPWD|__CF_USER_TEXT_ENCODING)=')"
  if [ -n "$extra" ] || [ "$PATH" != "$TOOL_PATH" ]; then
    echo "auto-update-apply: --env-cleaned is only for the script's own clean re-run: the environment holds more than the kept variables, or PATH is not the system folders" >&2
    exit 64
  fi
  shift
fi
RESUME=0 MODE="" CHECKOUT="" COMMIT="" ZIP="" PIN="" TEAM="" DEST="" RESULT="" TO="" HEALTH="" HEALTH_WAIT=300 NEWV="" REPO_URL="" RELEASE_VER="" ARCHIVE=0 TARBALL="" TAG="" TREE="" LIST_SHA="" CHECKED="" PNPM_BIN="" BUN_BIN="" GIT_BIN=git
TREE_STAMP="" APP_SEAL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --checkout|--commit|--zip|--sha256|--team|--dest|--result|--to|--health-file|--health-wait|--version|--repo-url|--release-version|--tarball|--tag|--tree-sha256|--list-sha256|--checked-sha256|--git|--pnpm|--bun|--tree-stamp|--app-seal)
      [ $# -ge 2 ] || { echo "auto-update-apply: $1 needs a value" >&2; exit 64; }
      case "$1" in
        --checkout) CHECKOUT="$2" ;; --commit) COMMIT="$2" ;; --zip) ZIP="$2" ;; --sha256) PIN="$2" ;;
        --tree-stamp) TREE_STAMP="$2" ;; --app-seal) APP_SEAL="$2" ;;
        --team) TEAM="$2" ;; --dest) DEST="$2" ;; --result) RESULT="$2" ;; --to) TO="$2" ;;
        --health-file) HEALTH="$2" ;; --health-wait) HEALTH_WAIT="$2" ;; --version) NEWV="$2" ;; --repo-url) REPO_URL="$2" ;; --release-version) RELEASE_VER="$2" ;;
        --tarball) TARBALL="$2" ;; --tag) TAG="$2" ;; --tree-sha256) TREE="$2" ;; --list-sha256) LIST_SHA="$2" ;; --checked-sha256) CHECKED="$2" ;; --pnpm) PNPM_BIN="$2" ;; --bun) BUN_BIN="$2" ;;
        --git) case "$2" in /*) [ -x "$2" ] || { echo "auto-update-apply: --git is not an executable file" >&2; exit 64; }; GIT_BIN="$2" ;; *) echo "auto-update-apply: --git needs a full path" >&2; exit 64 ;; esac ;;
      esac
      shift 2 ;;
    --archive) ARCHIVE=1; shift ;;
    --resume) RESUME=1; shift ;;
    --prepare|--swap|--restore|--preflight|--prepare-archive|--cleanup|--move-in) [ -z "$MODE" ] || { echo "auto-update-apply: one mode only" >&2; exit 64; }; MODE="${1#--}"; shift ;;
    *) echo "auto-update-apply: unknown argument $1" >&2; exit 64 ;;
  esac
done
[ -n "$MODE" ] && [ -n "$CHECKOUT" ] && [ -n "$RESULT" ] || { echo "auto-update-apply: a mode, --checkout and --result are required" >&2; exit 64; }
SEMVER_RE='^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$'
if [ "$RESUME" = 1 ] && { [ "$MODE" != swap ] || [ -z "$HEALTH" ] || [ -z "$NEWV" ]; }; then
  echo "auto-update-apply: --resume goes with a --swap that has --health-file and --version" >&2; exit 64
fi
if [ "$RESUME" = 1 ] && ! [[ "$NEWV" =~ $SEMVER_RE ]]; then echo "auto-update-apply: --version is X.Y.Z" >&2; exit 64; fi
if [ "$ARCHIVE" = 1 ]; then
  case "$MODE" in swap|move-in|restore|preflight|cleanup) ;; *) echo "auto-update-apply: --archive goes with --swap, --move-in, --restore, --preflight or --cleanup" >&2; exit 64 ;; esac
elif [ "$MODE" = cleanup ] || [ "$MODE" = move-in ]; then echo "auto-update-apply: --$MODE goes with --archive" >&2; exit 64
fi
if [ "$ARCHIVE" = 1 ] || [ "$MODE" = prepare-archive ]; then
  while [ "${CHECKOUT%/}" != "$CHECKOUT" ]; do CHECKOUT="${CHECKOUT%/}"; done
  [ -n "$CHECKOUT" ] || { echo "auto-update-apply: --checkout is not a folder" >&2; exit 64; }
  # pnpm and bun live outside the system folders: by absolute path, an executable regular file, or not at all
  for tool in "$PNPM_BIN" "$BUN_BIN"; do
    [ -z "$tool" ] || { [[ "$tool" = /* ]] && [ -f "$tool" ] && [ -x "$tool" ]; } \
      || { echo "auto-update-apply: --pnpm and --bun need an absolute path to an executable file" >&2; exit 64; }
  done
fi
[ -z "$RELEASE_VER" ] || [[ "$RELEASE_VER" =~ $SEMVER_RE ]] || { echo "auto-update-apply: --release-version is X.Y.Z" >&2; exit 64; }
case "$MODE" in
  restore) [ "$ARCHIVE" = 1 ] || [ -n "$TO" ] || { echo "auto-update-apply: --restore needs --to" >&2; exit 64; }
    [ -z "$COMMIT" ] || [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "auto-update-apply: --commit needs a full commit id" >&2; exit 64; } ;;
  prepare) [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "auto-update-apply: --commit needs a full commit id" >&2; exit 64; }
    [ -z "$NEWV" ] || [[ "$NEWV" =~ $SEMVER_RE ]] || { echo "auto-update-apply: --version is X.Y.Z" >&2; exit 64; } ;;
  prepare-archive)
    [ -n "$TARBALL" ] && [[ "$PIN" =~ ^[0-9a-f]{64}$ ]] && [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] && [[ "$NEWV" =~ $SEMVER_RE ]] \
      && { [ "$TAG" = "$NEWV" ] || [ "$TAG" = "v$NEWV" ] || [ "$TAG" = "mac-v$NEWV" ]; } \
      && { [ -z "$TREE" ] || [[ "$TREE" =~ ^[0-9a-f]{64}$ ]]; } \
      || { echo "auto-update-apply: --prepare-archive needs --tarball, --sha256, --commit (a full id), --version (X.Y.Z) and --tag (that, v<that> or mac-v<that>)" >&2; exit 64; } ;;
  move-in)
    [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] && [[ "$NEWV" =~ $SEMVER_RE ]] && [[ "$TREE" =~ ^[0-9a-f]{64}$ ]] \
      || { echo "auto-update-apply: --move-in needs --commit (a full id), --version (X.Y.Z) and --tree-sha256 (what --prepare-archive printed)" >&2; exit 64; } ;;
  swap)
    if [ "$ARCHIVE" = 1 ]; then
      [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] && [[ "$NEWV" =~ $SEMVER_RE ]] && [[ "$TREE" =~ ^[0-9a-f]{64}$ ]] \
        || { echo "auto-update-apply: --swap --archive needs --commit (a full id), --version (X.Y.Z) and --tree-sha256 (what --prepare-archive printed)" >&2; exit 64; }
      [[ "$PIN" =~ ^[0-9a-f]{64}$ ]] && [[ "$TEAM" =~ ^[A-Z0-9]{10}$ ]] && { [ -f "$ZIP" ] || [ "$RESUME" = 1 ]; } && [ -n "$DEST" ] \
        || { echo "auto-update-apply: --swap --archive needs --zip, --sha256, --team and --dest" >&2; exit 64; }
    else
    [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] && [ -n "$TO" ] && [[ "$PIN" =~ ^[0-9a-f]{64}$ ]] && [[ "$TEAM" =~ ^[A-Z0-9]{10}$ ]] && { [ -f "$ZIP" ] || [ "$RESUME" = 1 ]; } && [ -n "$DEST" ] \
      || { echo "auto-update-apply: --swap needs --commit, --to, --zip, --sha256, --team and --dest" >&2; exit 64; }
    fi
    [[ "$HEALTH_WAIT" =~ ^[0-9]{1,5}$ ]] || { echo "auto-update-apply: --health-wait is whole seconds" >&2; exit 64; } ;;
esac
# System tools by full path, from the TOOL_DIRS folders only (never through PATH, which may lead with a user-writable folder, and no variable of the
# environment names a folder). A tool in none of them is left as its /usr/bin name, so it fails loudly instead of being found somewhere else.
tool() { local d; for d in $TOOL_DIRS; do [ -x "$d/$1" ] && { printf '%s' "$d/$1"; return 0; }; done; printf '%s' "/usr/bin/$1"; }
LS="$(tool ls)" GREP="$(tool grep)" MKTEMP="$(tool mktemp)" RM="$(tool rm)" MV="$(tool mv)" AWK="$(tool awk)" PS="$(tool ps)" SLEEP="$(tool sleep)" SEQ="$(tool seq)" BASH_BIN="$(tool bash)" OPEN="$(tool open)" OSASCRIPT="$(tool osascript)"
TAR="$(tool tar)" SHASUM="$(tool shasum)" SHA256SUM="$(tool sha256sum)" FIND="$(tool find)" STAT="$(tool stat)" CP="$(tool cp)" GZIP="$(tool gzip)" CHMOD="$(tool chmod)" MKDIR="$(tool mkdir)"
DATE="$(tool date)" DF="$(tool df)" HEAD="$(tool head)" WC="$(tool wc)" TR="$(tool tr)" SED="$(tool sed)" SORT="$(tool sort)" DIRNAME="$(tool dirname)" PRINTF="$(tool printf)" CODESIGN="$(tool codesign)"
GIT_RUN=(/usr/bin/env -i GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_NO_REPLACE_OBJECTS=1)
for v in PATH HOME LANG LC_ALL TMPDIR http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY; do
  [ -z "${!v:-}" ] || GIT_RUN+=("$v=${!v}")
done
# net <command>...: a download. One that fails with the proxy the app took from the Mac's settings (TALOS_MAC_PROXY names it; one somebody set
# has no such mark and stays) runs once more without it, in a subshell: what comes after tries the proxy first again.
net() {
  "$@" && return 0
  local rc=$?
  [ -n "${TALOS_MAC_PROXY:-}" ] && [ "${HTTPS_PROXY:-}" = "$TALOS_MAC_PROXY" ] || return "$rc"
  ( unset HTTPS_PROXY TALOS_MAC_PROXY; GIT_RUN+=(HTTPS_PROXY=); "$@" )
}
# (--git-dir and --work-tree are given outright, so a core.worktree or a GIT_DIR cannot move them; no commit graph, no replace objects)
g() {
  "${GIT_RUN[@]}" "$GIT_BIN" -c core.fsmonitor= -c core.hooksPath=/dev/null -c core.commitGraph=false \
    -c core.alternateRefsCommand= -c maintenance.auto=false -c gc.auto=0 \
    --git-dir="$CHECKOUT/.git" --work-tree="$CHECKOUT" -C "$CHECKOUT" "$@" </dev/null
}
# What a plain clone (and a developer's) has in its own config. A fresh clone writes the first eight; branch.* and remote.*.url/fetch
# are for more branches and remotes (a fork has an upstream remote); user.name and user.email are a developer's. Anything else (a
# program: core.fsmonitor, core.sshCommand, core.pager, filter.*, alias.*, include.*, ...) refuses the checkout.
config_allowed() {  # config_allowed <key> <value>
  # scripts/install-hooks.sh (run by the checkout's own pnpm install) sets core.hooksPath to the checkout's own .githooks: that value only
  [ "$1" = core.hookspath ] && [ "$2" = .githooks ] && return 0
  case "$1" in
    core.repositoryformatversion|core.filemode|core.bare|core.logallrefupdates|core.ignorecase|core.precomposeunicode) return 0 ;;
    remote.*.url|remote.*.fetch|branch.*.remote|branch.*.merge|branch.*.rebase|user.name|user.email|talos.nohooks) return 0 ;;
  esac
  return 1
}
# 0 when the checkout is a plain clone git can be trusted to read; else 1, and PF_WHY says which word to answer with.
PF_WHY=checkout-config
preflight() {
  local gd="$CHECKOUT/.git" f ent keys top
  if [ ! -e "$gd" ] && [ ! -L "$gd" ]; then PF_WHY=checkout; return 1; fi
  [ -d "$gd" ] && [ ! -L "$gd" ] || return 1
  # (commondir and gitdir make git read its config, refs, grafts, shallow and alternates from ANOTHER folder)
  for f in info/attributes info/grafts shallow objects/info/alternates config.worktree commondir gitdir; do
    if [ -e "$gd/$f" ] || [ -L "$gd/$f" ]; then return 1; fi
  done
  [ -z "$("$LS" -A "$gd/refs/replace" 2>/dev/null)" ] || return 1
  if "$GREP" -qs ' refs/replace/' "$gd/packed-refs"; then return 1; fi
  # (-z: each entry is "key", a newline, the value, a NUL; read through a file so a NUL survives)
  keys="$("$MKTEMP" "${TMPDIR:-/tmp}/apply-cfg.XXXXXX")" || return 1
  if ! g config --local --no-includes --list -z > "$keys" 2>/dev/null; then "$RM" -f "$keys"; return 1; fi
  while IFS= read -r -d '' ent; do
    config_allowed "${ent%%$'\n'*}" "${ent#*$'\n'}" || { "$RM" -f "$keys"; return 1; }
  done < "$keys"
  "$RM" -f "$keys"
  top="$(g rev-parse --show-toplevel 2>/dev/null)" || { PF_WHY=checkout; return 1; }
  [ -n "$top" ] && [ "$(cd "$top" 2>/dev/null && pwd -P)" = "$(cd "$CHECKOUT" 2>/dev/null && pwd -P)" ] || { PF_WHY=checkout; return 1; }
  return 0
}
# The commit from the explicit address the app gave (https; a local path or file:// only for tests), never from the checkout's remote.
fetch_release() {  # fetch_release <what to fetch>...
  local scheme=https
  case "$REPO_URL" in https://*) ;; file://*|/*) scheme=file ;; *) return 1 ;; esac
  net g -c protocol.allow=never -c "protocol.$scheme.allow=always" -c credential.helper= -c core.askPass=/bin/false -c core.sshCommand=/bin/false \
    fetch --quiet "$REPO_URL" "$@"
}
say() { echo "auto-update-apply: $*"; }
timed() { local TIMEFORMAT="apply: $1 %3R s"; shift; time "$@"; }
# A < B for X.Y.Z versions.
semver_lt() { "$AWK" -v a="$1" -v b="$2" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) { if (x[i] + 0 < y[i] + 0) exit 0; if (x[i] + 0 > y[i] + 0) exit 1 } exit 1 }'; }
# Whether COMMIT is a public release's own commit (a tag mac-vX.Y.Z) of a version LOWER than --release-version: a checkout on an older release
# that is not in the history of this app's release (a sibling, not an ancestor). Decided ONLY from `git ls-remote` of --repo-url, asked now, by the
# hardened git and the same address rules as fetch_release, but with no repository at all. NO ref is written anywhere: the checkout's own tags and refs are a folder an agent
# can write to, and are never believed. The peeled line (^{}) of an annotated tag is its commit. Any failure is "no" (fail closed).
release_sibling() {  # release_sibling <commit>
  local c="$1" scheme=https out sha ref v
  [ -n "$RELEASE_VER" ] && [[ "$c" =~ ^[0-9a-f]{40}$ ]] || return 1
  case "$REPO_URL" in https://*) ;; file://*|/*) scheme=file ;; *) return 1 ;; esac
  # NOT through g(): that reads the checkout's .git/config, which an agent can add `url.<x>.insteadOf` to after the preflight. Run from / with
  # no repository (GIT_CEILING_DIRECTORIES), no system or user config (GIT_RUN), and the same protocol hardening.
  tags() {
    "${GIT_RUN[@]}" GIT_CEILING_DIRECTORIES=/ "$GIT_BIN" -c protocol.allow=never -c "protocol.$scheme.allow=always" -c credential.helper= \
      -c core.askPass=/bin/false -c core.sshCommand=/bin/false -C / ls-remote --tags -- "$REPO_URL" 'refs/tags/mac-v*' 2>/dev/null </dev/null
  }
  out="$(net tags)" || return 1
  while IFS=$'\t' read -r sha ref; do
    [ "$sha" = "$c" ] || continue
    v="${ref#refs/tags/mac-v}"; v="${v%^\{\}}"
    [[ "$v" =~ $SEMVER_RE ]] && semver_lt "$v" "$RELEASE_VER" && return 0
  done <<< "$out"
  return 1
}

# Name the release in `git describe` (the bridge's "bridge up" line): fetch ONLY the release's own tag, mac-v<version>, when --version was
# given and the clone lacks it, and keep it only when it names the release's commit. Never fatal: a missing tag costs a plainer name.
release_tag() {
  [ -n "$NEWV" ] || return 0
  local ref="refs/tags/mac-v$NEWV" peeled
  # a tag of this name that is already here (an older fetch, or the `--tags` fallback) is checked too: one that names another commit goes
  if g rev-parse --verify --quiet "$ref" >/dev/null 2>&1; then
    peeled="$(g rev-parse --verify --quiet "$ref^{commit}" 2>/dev/null)"
    [ "$peeled" = "$COMMIT" ] && return 0
    g tag -d "mac-v$NEWV" >/dev/null 2>&1 || return 0
  fi
  fetch_release --no-tags "$ref:$ref" >/dev/null 2>&1 || true   # --no-tags: a fetch by address would also follow the other tags
  peeled="$(g rev-parse --verify --quiet "$ref^{commit}" 2>/dev/null)" || return 0
  [ "$peeled" = "$COMMIT" ] || g tag -d "mac-v$NEWV" >/dev/null 2>&1 || true
  return 0
}

# The outcome, written whole (temp file, then rename) so a reader never sees half of it.
result() {  # result <ok true|false> [why] [restored true|false]
  local body tmp
  if [ "$1" = true ]; then body="{\"v\":1,\"ok\":true,\"step\":\"$MODE\"${RESULT_EXTRA:-}}"
  elif [ -n "${3:-}" ]; then body="{\"v\":1,\"ok\":false,\"step\":\"$MODE\",\"why\":\"$2\",\"restored\":$3}"
  else body="{\"v\":1,\"ok\":false,\"step\":\"$MODE\",\"why\":\"$2\"}"; fi
  tmp="$RESULT.$$.tmp"
  ( umask 077; printf '%s\n' "$body" > "$tmp" ) && "$MV" -f "$tmp" "$RESULT"
}

# The packages: pnpm when the Mac has it, else bun (the app's own, last on the PATH it passes): the same choice the app made when it first
# installed this clone (scripts/install-js.sh), with the same flags. TALOS_JS_RUNTIME=bun forces bun.
# With bun only the bridge's own packages come (BUN_ONLY), as at the first setup; what an older install has beside them stays. A checkout
# with a built relay (`talos-app relay-local` may run it) gets every package, as before.
BUN_ONLY=--filter=@talos-app/bridge
[ ! -e "$CHECKOUT/apps/relay/dist/index.js" ] || BUN_ONLY=
deps() {
  ( cd "$CHECKOUT" || exit 1
    export NODE_USE_SYSTEM_CA=1   # pnpm and bun trust the certificates this Mac trusts too (a company's own, #2506)
    if [ "${TALOS_JS_RUNTIME:-}" = bun ] || ! command -v pnpm >/dev/null 2>&1; then TALOS_NO_HOOKS=1 bun install --frozen-lockfile --ignore-scripts $BUN_ONLY </dev/null
    else pnpm install --frozen-lockfile </dev/null; fi )
}
# Changes of its own: a tracked file changed, a file the repo's own TRACKED .gitignore files do not ignore (so .git/info/exclude hides
# nothing), an untracked .gitignore in any case (it could hide the rest; the Mac's disk reads .GITIGNORE as one), or an assume-unchanged /
# skip-worktree entry (a lower-case tag in ls-files -v, or S). What those .gitignore files
# ignore is left alone (#1322): node_modules, the local relay's apps/web/dist and apps/relay/dist, __pycache__, .env files; checking out
# the release keeps them. CLEAN_WHAT names the first few for the refusal. Any step that fails (git, awk, tr) is a refusal.
clean() {
  local out bad
  CLEAN_WHAT=""
  out="$(g -c core.untrackedCache=false status --porcelain --untracked-files=no --ignore-submodules=all 2>/dev/null)" || return 1
  bad="$(printf '%s\n' "$out" | "$AWK" 'length { print substr($0, 4) }')" || return 1
  out="$(g ls-files --others --exclude-per-directory=.gitignore 2>/dev/null)" || return 1
  bad="$bad"$'\n'"$out"
  # -z: no quoting (a quoted "caf\303\251/.gitignore" would not end in the name); a newline in a name only splits it, and the last piece
  # still ends in .gitignore. Matched without case.
  out="$(g ls-files -z --others --ignored --exclude-per-directory=.gitignore 2>/dev/null | "$TR" '\0' '\n'; p=("${PIPESTATUS[@]}"); [ "${p[0]}" = 0 ] && [ "${p[1]}" = 0 ])" || return 1
  # Claude Code writes types/.gitignore (a lone *) inside the plugin after a CLI start: not planted, when the tracked .gitignore ignores that folder.
  local tyd=plugins/talos-app-mod/.claude-plugin/types/ tyskip=""
  # The repo's root .gitignore names the folder, or the plugin's own tracked one does (it has since the plugin began).
  { "$GREP" -qxF "$tyd" "$CHECKOUT/.gitignore" || "$GREP" -qxF .claude-plugin/types/ "$CHECKOUT/plugins/talos-app-mod/.gitignore"; } 2>/dev/null && tyskip="$tyd.gitignore"
  bad="$bad"$'\n'"$(printf '%s\n' "$out" | "$AWK" -v skip="$tyskip" '{ l = tolower($0) } l ~ /(^|\/)\.gitignore$/ && l !~ /(^|\/)node_modules\// && $0 != skip')" || return 1
  out="$(g ls-files -v 2>/dev/null)" || return 1
  bad="$bad"$'\n'"$(printf '%s\n' "$out" | "$AWK" '/^[a-zS] / { print substr($0, 3) }')" || return 1
  CLEAN_WHAT="$(printf '%s\n' "$bad" | "$AWK" 'length { n++; gsub(/[^ -~]/, "?"); if (n <= 3) w = w (n > 1 ? ", " : "") $0 } END { if (n > 3) w = w " and " n - 3 " more"; print w }')" || return 1
  [ -z "$CLEAN_WHAT" ]
}

# Whether REF (a branch, or a commit) is the release's commit or in its history. With no --commit there is nothing to compare with.
in_release() {
  local c
  [ -n "$COMMIT" ] || return 0
  if g show-ref --verify --quiet "refs/heads/$1"; then c="$(g rev-parse --verify --quiet "refs/heads/$1^{commit}")"
  else c="$(g rev-parse --verify --quiet "$1^{commit}")"; fi
  [ -n "$c" ] || return 1
  g merge-base --is-ancestor "$c" "$COMMIT" || release_sibling "$c"
}

# A git that was cut off (power lost, killed) leaves its lock file, and every later checkout then refuses. It goes only when no git process works in
# this checkout: one whose folder cannot be read counts as working here. Non-zero: a lock is there and stays.
clear_locks() {
  local co pids p args cwd
  { [ -e "$CHECKOUT/.git/index.lock" ] || [ -e "$CHECKOUT/.git/HEAD.lock" ]; } || return 0
  co="$(cd "$CHECKOUT" && pwd -P)" || return 1
  pids="$("$PS" -axo pid=,comm= 2>/dev/null | "$AWK" '{ p = $1; sub(/^[ \t]*[0-9]+[ \t]+/, ""); n = split($0, a, "/"); if (a[n] == "git") print p }')" || return 1
  for p in $pids; do
    cwd="$("$(tool lsof)" -a -p "$p" -d cwd -Fn 2>/dev/null | "$SED" -n 's/^n//p')"
    args="$("$PS" -ww -o command= -p "$p" 2>/dev/null)" || continue   # it ended meanwhile
    case "$args" in *"$CHECKOUT"*|*"$co"*) return 1 ;; esac
    case "$cwd/" in /|"$co"/*) return 1 ;; esac
  done
  say "removing the lock file a stopped git left"
  "$RM" -f "$CHECKOUT/.git/index.lock" "$CHECKOUT/.git/HEAD.lock"
}
# The way back overwrites changed files. One that is neither the release's nor REF's (somebody's edit, or half written by the cut) is first
# copied beside the result, in changed-files-<time>. The index is the release's here; without the release every file that is not REF's is copied.
# A file only REF has is in one of the two lists, so it is compared with REF's by its content.
set_aside() {  # set_aside <ref> [<ref> again, when the release is not here]
  local d f; d="$("$DIRNAME" "$RESULT")/changed-files-$("$(tool date)" +%Y%m%d-%H%M%S)"
  { { g diff --name-only -z ${2:+"$2"} -- && g diff --name-only -z "$1" --; } | "$TR" '\0' '\n' | "$AWK" 'seen[$0]++' && { [ -n "${2:-}" ] ||
    g diff --name-only --no-renames --diff-filter=D -z "$1" "$COMMIT" -- | "$TR" '\0' '\n' | while IFS= read -r f; do
      [ ! -f "$CHECKOUT/$f" ] || [ "$(g hash-object -- "$f")" = "$(g rev-parse "$1:$f")" ] || "$PRINTF" '%s\n' "$f"
    done; }; } | while IFS= read -r f; do
    [ -f "$CHECKOUT/$f" ] || continue
    ( umask 077; "$MKDIR" -p "$d/$("$DIRNAME" "$f")" && "$CP" -pP "$CHECKOUT/$f" "$d/$f" ) || exit 1
  done
}
# Back to REF: a branch name is checked out as that branch, anything else as a detached commit. Never to a REF outside the release's history.
# Forced: a git cut off in the middle leaves files of both versions, whichever commit HEAD names, and a plain checkout keeps or refuses them. With
# the release's list of files as the index, the checkout also removes the files only the release has. 0 only when every tracked file is REF's; a
# file git does not know (somebody's own) stays and does not count.
move_back() {
  local ref="$1" to="$1" how=--detach left
  preflight || return 1
  in_release "$ref" || return 1
  clear_locks || return 1
  # cut short before the packages are in: the old commit is there and its packages may not be, so the app runs --restore again (restoreCheckout)
  : 2>/dev/null > "$("$DIRNAME" "$RESULT")/packages-due" || true
  if g show-ref --verify --quiet "refs/heads/$ref"; then to="refs/heads/$ref" how=""; fi
  if [ -n "$COMMIT" ] && g cat-file -e "$COMMIT^{commit}" 2>/dev/null; then
    g read-tree "$COMMIT" || return 1
    g update-index -q --refresh >/dev/null 2>&1 || true
    set_aside "$to" || return 1
  else set_aside "$to" "$to" || return 1; fi
  g checkout --quiet --force $how "$ref" || return 1
  left="$(g -c core.untrackedCache=false status --porcelain --untracked-files=no --ignore-submodules=all 2>/dev/null)" && [ -z "$left" ] || return 1
  net deps >/dev/null 2>&1 || say "warning: the packages of $ref could not be installed again"
  "$RM" -f "$("$DIRNAME" "$RESULT")/packages-due"
  return 0
}


# ---- the archive checkout (auto-update-apply-archive.sh, beside this file): only the archive modes read it ----
if [ "$ARCHIVE" = 1 ] || [ "$MODE" = prepare-archive ]; then . "$("$DIRNAME" "$0")/auto-update-apply-archive.sh" || exit 64; fi
# The kit's `current` link as it was before ensure_kit moved it ("none" when there was no link): fail_back and roll_back put it back, so an update that
# does not happen leaves the kit on the release the old app runs from. Set only once ensure_kit has run; nothing here can fail the way out.
# The same target stands in KIT_PREV_FILE, for a run that did not make the move itself: the guard, and --restore after a swap that was cut short.
KIT_PREV_FILE="$("$DIRNAME" "$RESULT")/kit-before-swap"
KIT_RELINK_SCRIPT="" KIT_PY="" KIT_VENDOR="" KIT_PREV=""
kit_current_back() {
  local out; [ -n "$KIT_PREV" ] && [ -n "$KIT_PY" ] && [ -f "$KIT_RELINK_SCRIPT" ] || return 0
  out="$(kit_py "$KIT_PY" -I -B "$KIT_RELINK_SCRIPT" relink --vendor "$KIT_VENDOR" --target "$KIT_PREV" 2>&1)" \
    && "$RM" -f "$KIT_PREV_FILE" || say "could not put the kit's current link back on $KIT_PREV: ${out##*$'\n'}" >&2
  KIT_PREV=""
}
# The python3 for the kit step, found the way the bridge does (apps/bridge/src/supervisor/worker-hook.ts appPython, then the PATH): TALOS_PYTHON
# when it passes kit_vet_python, else the first python3 on PATH that is not Apple's stub and passes it too. Prints the path, or nothing.
kit_real_file() {  # the file with every link followed
  local p="$1" t n=0 d
  while [ -L "$p" ] && [ "$n" -lt 40 ]; do
    t="$(readlink "$p")" || return 1
    case "$t" in /*) p="$t" ;; *) p="$("$DIRNAME" "$p")/$t" ;; esac
    n=$((n + 1))
  done
  d="$(cd -P "$("$DIRNAME" "$p")" 2>/dev/null && pwd -P)" || return 1
  printf '%s/%s' "$d" "${p##*/}"
}
kit_owner_mode() { "$STAT" -c '%u %a %g' "$1" 2>/dev/null || "$STAT" -f '%u %Mp%Lp %g' "$1" 2>/dev/null; }
# kit_vet_python <path> <app|path>: the checks both sources share (real name python3[.N], not a #! script, no folder above it that anyone but root or
# this user owns, or others or a group other than admin (gid 80) can write, a sticky root folder aside; and the file itself owned by root or this user and
# not writable by group or others, with no admin exception). This is the updater's own rule: the threat here is other accounts on the Mac, so stock Homebrew
# (user:admin 775 folders) is fine. The bridge's worker-hook.ts is stricter on purpose (its threat is the session's own agent) and has no gid-80 exception; issue #425, closed. Kind app (TALOS_PYTHON) adds: root's own, or inside the real <TALOS_APP_HOME>/python.
# Kind path (a PATH candidate) adds: not inside $HOME (the bridge fences HOME, worker-hook.ts). Prints the real path, or returns 1.
kit_vet_python() {
  local p="$1" kind="$2" real tree u m g me d home n
  [[ "$p" = /* ]] && [ -f "$p" ] && [ -x "$p" ] || return 1
  real="$(kit_real_file "$p")" || return 1
  [[ "${real##*/}" =~ ^python3(\.[0-9]+)*$ ]] || return 1
  [ "$("$HEAD" -c 2 "$real" 2>/dev/null | LC_ALL=C "$TR" -d '\000')" != '#!' ] || return 1
  me="$(/usr/bin/id -u)"
  read -r u m g < <(kit_owner_mode "$real") || return 1
  (( (8#$m & 8#022) == 0 )) || return 1   # the file itself: nobody but its owner can write it, and no admin exception
  [ "$u" = 0 ] || [ "$u" = "$me" ] || return 1
  if [ "$kind" = app ]; then
    if [ "$u" != 0 ]; then
      [[ "${TALOS_APP_HOME:-}" = /* ]] && tree="$(cd -P "$TALOS_APP_HOME/python" 2>/dev/null && pwd -P)" || return 1
      case "$real" in "$tree"/*) ;; *) return 1 ;; esac
    fi
  elif [ -n "${HOME:-}" ]; then
    home="$(cd -P "$HOME" 2>/dev/null && pwd -P)" || home="$HOME"
    case "$real" in "${home%/}"/*) return 1 ;; esac
  fi
  d="$real"
  for ((n = 0; n < 64; n++)); do
    d="$("$DIRNAME" "$d")"
    read -r u m g < <(kit_owner_mode "$d") || return 1
    # group-writable is allowed for exactly one stock case: the admin group (gid 80, by number, never by name) on a folder that root or this user owns
    # (Homebrew's /opt/homebrew/Cellar is user:admin 775). World-writable stays refused, a sticky root folder aside. (The bridge differs on purpose, see above.)
    if (( (8#$m & 8#002) != 0 )) && ! { (( (8#$m & 8#1000) != 0 )) && [ "$u" = 0 ]; }; then return 1; fi
    if (( (8#$m & 8#020) != 0 )) && ! { [ "$g" = 80 ] && { [ "$u" = 0 ] || [ "$u" = "$me" ]; }; } && ! { (( (8#$m & 8#1000) != 0 )) && [ "$u" = 0 ]; }; then return 1; fi
    [ "$u" = 0 ] || [ "$u" = "$me" ] || return 1
    [ "$d" != / ] || break
  done
  printf '%s\n' "$real"
}
# kit_is_stub <file>: the stub look (talos_is_shim, paths and xcode-select only; nothing is run) in a clean subshell: the system folders for PATH, and none of
# the caller's DEVELOPER_DIR (it makes `xcode-select -p` succeed on a Mac with no tools, so the stub would count as real) or the test seams of _talos_py.sh.
kit_is_stub() { ( unset DEVELOPER_DIR SDKROOT TOOLCHAINS TALOS_TEST_SHIM_PYTHON TALOS_TEST_SHIM_GIT; PATH="$TOOL_PATH"; talos_is_shim "$1" ); }
KIT_SYSTEM_PYTHON=/usr/bin/python3   # the last choice of kit_python (a test rewrites this line, as it does TOOL_DIRS)
kit_python() {
  local lib="$CHECKOUT/kit/scripts/_talos_py.sh" dir cand real
  if [ -n "${TALOS_PYTHON:-}" ] && real="$(kit_vet_python "$TALOS_PYTHON" app)"; then printf '%s\n' "$real"; return 0; fi
  [ -f "$lib" ] && . "$lib" 2>/dev/null || return 1
  while IFS= read -r -d ':' dir || [ -n "$dir" ]; do
    [[ "$dir" = /* ]] || { dir=""; continue; }
    cand="$dir/python3"
    if [ -f "$cand" ] && [ -x "$cand" ] && ! kit_is_stub "$cand" && real="$(kit_vet_python "$cand" path)"; then printf '%s\n' "$real"; return 0; fi
    dir=""
  done <<< "$PATH:"
  # nothing on PATH passed: Apple's own /usr/bin/python3, but only when it is a real interpreter and not the command line tools stub. talos_is_shim only
  # looks at paths and asks xcode-select; the file is never run to find out (on a Mac without the tools it would open the install dialog).
  cand="$KIT_SYSTEM_PYTHON"
  if [ -f "$cand" ] && [ -x "$cand" ] && ! kit_is_stub "$cand" && real="$(kit_vet_python "$cand" path)"; then printf '%s\n' "$real"; return 0; fi
  return 1
}
# /usr/bin/python3 is an xcrun launcher that obeys DEVELOPER_DIR, SDKROOT and TOOLCHAINS: the kit's python runs without them (also under the archive modes' env -i, which has none)
kit_py() { /usr/bin/env -u DEVELOPER_DIR -u SDKROOT -u TOOLCHAINS "$@"; }
kit_prev_load() {
  [ -s "$KIT_PREV_FILE" ] && KIT_PY="$(kit_python)" || return 0
  KIT_RELINK_SCRIPT="$CHECKOUT/kit/scripts/plugin-release.py"
  KIT_VENDOR="$(kit_py "$KIT_PY" -I -B "$KIT_RELINK_SCRIPT" paths 2>/dev/null </dev/null | "$SED" -n 's/^vendor=//p')"
  [ -z "$KIT_VENDOR" ] || KIT_PREV="$("$HEAD" -n 1 "$KIT_PREV_FILE")"
}
if [ "$ARCHIVE" = 1 ]; then
  if [ "$MODE" = preflight ]; then archive_preflight; fi
  # a second updater never runs beside one that is at work (the guard, started by a timer, just steps back)
  if ! take_lock; then [ "$RESUME" = 1 ] && exit 0; result false stopped; say "another update is at work; nothing was changed" >&2; exit 20; fi
  [ "$MODE" != restore ] || archive_restore
  if [ "$MODE" = cleanup ]; then
    if drop_previous; then result true; exit 0; fi
    result false checkout; exit 21
  fi
fi

if [ "$ARCHIVE" != 1 ] && [ "$RESUME" != 1 ] && ! preflight; then
  say "$CHECKOUT is not a plain git clone ($PF_WHY); nothing was changed" >&2
  # a swap runs after the checkout moved: nothing here can put it back safely, and the result says so
  if [ "$MODE" = swap ]; then result false "$PF_WHY" false; exit 21; fi
  result false "$PF_WHY"; exit 20
fi

if [ "$MODE" = preflight ]; then
  clean || { result false dirty; say "the checkout $CHECKOUT has changes of its own (or hides some): ${CLEAN_WHAT:-unreadable}; nothing was changed" >&2; exit 20; }
  result true; say "the checkout is a plain clone with no changes of its own"; exit 0
fi

if [ "$MODE" = restore ]; then
  in_release "$TO" || { result false local-commits; say "$TO is not in the history of $COMMIT; nothing was changed" >&2; exit 20; }
  kit_prev_load; kit_current_back   # while the new tree, whose script does it, is still there
  if move_back "$TO"; then result true; say "the checkout is back on $TO"; exit 0; fi
  result false checkout false; say "could not put the checkout back on $TO" >&2; exit 21
fi

if [ "$MODE" = prepare ]; then
  # A checkout with nothing of its own changed: an edited install.sh would decide the swap.
  clean || { result false dirty; say "the checkout $CHECKOUT has changes of its own: ${CLEAN_WHAT:-unreadable}; nothing was changed" >&2; exit 20; }
  OLD_REF="$(g symbolic-ref --quiet --short HEAD 2>/dev/null || g rev-parse HEAD)"
  # The release's commit, from the public repo (fetched while the app waited; once more here if it is not there).
  if ! g cat-file -e "$COMMIT^{commit}" 2>/dev/null; then
    fetch_release "$COMMIT" >/dev/null 2>&1 || fetch_release --tags >/dev/null 2>&1 || true
    g cat-file -e "$COMMIT^{commit}" 2>/dev/null || { result false checkout; say "commit $COMMIT is not in the public repo" >&2; exit 20; }
  fi
  # HEAD must be in the release's history: a checkout with commits of its own is not moved (and so never moved back to and installed).
  # A release that is OLDER than HEAD (the commit is in HEAD's history) is its own refusal: the app decides what to do about it.
  HEAD_NOW="$(g rev-parse --verify --quiet 'HEAD^{commit}')"
  if ! g merge-base --is-ancestor "$HEAD_NOW" "$COMMIT" 2>/dev/null; then
    if g merge-base --is-ancestor "$COMMIT" "$HEAD_NOW" 2>/dev/null; then
      result false older-release; say "the release is older than the checkout; nothing was changed" >&2; exit 20
    fi
    release_sibling "$HEAD_NOW" || { result false local-commits; say "the checkout has commits that are not in the release's history; nothing was changed" >&2; exit 20; }
    say "the checkout is on an older public release ($HEAD_NOW), which is not in the history of $COMMIT"
  fi
  # From here the checkout moves: any way out but success puts it back (a SIGKILL cannot be caught; the app restores then).
  DONE=0
  undo() {
    DONE=1
    if move_back "$OLD_REF"; then result false "$1" true; else result false "$1" false; fi
    exit 21
  }
  trap '[ "$DONE" = 1 ] || undo stopped' EXIT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  trap 'exit 130' INT
  g checkout --quiet --detach "$COMMIT" || undo checkout
  [ "$(g rev-parse HEAD)" = "$COMMIT" ] || undo checkout
  say "the checkout is on $COMMIT (it was on $OLD_REF)"
  release_tag
  net deps || undo deps
  DONE=1
  result true
  exit 0
fi

# swap: still the prepared commit, still clean, or nothing is swapped (the checkout goes back to REF). With --archive: the prepared
# DIR.next goes in place of DIR (DIR becomes DIR.previous), and a way out puts them back.
DONE="$RESUME"   # a resumed swap that is stopped decides nothing: the timer starts it again
put_back() { if [ "$ARCHIVE" = 1 ]; then archive_put_back; else move_back "$TO"; fi; }
fail_back() {
  DONE=1
  kit_current_back
  if put_back; then result false "$1" true; else result false "$1" false; fi
}
trap '[ "$DONE" = 1 ] || { fail_back stopped; exit 21; }' EXIT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'exit 130' INT
if [ "$RESUME" = 1 ]; then :   # the checkout moved before the Mac went away
elif [ "$ARCHIVE" = 1 ]; then
  timed move_folders archive_move_in; rc=$?
  if [ "$rc" = 1 ]; then DONE=1; result false checkout; say "$NEXT is not a prepared release (or a link is in the way); nothing was changed" >&2; exit 20; fi
  if [ "$rc" = 3 ]; then DONE=1; result false archive; say "$NEXT is not the tree --prepare-archive digested; nothing was changed" >&2; exit 20; fi
  if [ "$rc" = 4 ]; then DONE=1; result false dirty; say "the checkout $CHECKOUT has changes of its own: ${CLEAN_WHAT}; nothing was changed" >&2; exit 20; fi
  if [ "$rc" != 0 ]; then fail_back checkout; say "could not move $NEXT into place" >&2; exit 21; fi
  say "$NEXT is now $CHECKOUT (the one before is $PREV)"
elif [ "$(g rev-parse HEAD 2>/dev/null)" != "$COMMIT" ] || ! clean; then
  fail_back checkout; say "the checkout $CHECKOUT is no longer the prepared commit, or has changes of its own${CLEAN_WHAT:+: $CLEAN_WHAT}" >&2; exit 21
fi
# The release's own install.sh: it checks the zip again (sha256, codesign, Gatekeeper, the team), quits Talos, swaps with the old
# copy kept, and opens the new one. A failure there leaves the old app in place (install.sh's own rule).
[ -z "$HEALTH" ] || [ "$RESUME" = 1 ] || "$RM" -f "$HEALTH"
INSTALLED=0
RESUME_FILE="swap-guard.sh"   # AutoUpdaterGuard.swift writes it, apps/chronos/bin/chronos-tick.sh runs it
RESUME_PAUSE=20
RESUME_TRIES=12   # how often the guard tries to put the previous app back, five minutes apart
# The version of an app, or nothing when it can't be read. PlistBuddy writes its errors to stdout (no file, an empty one), so its words count
# only when it succeeded and they start as a version does: an error taken for a version would pass a missing or cut-off app as a good one.
plist_version() {
  local v
  v="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$1/Contents/Info.plist" 2>/dev/null)" || return 0
  case "$v" in [0-9]*) printf '%s\n' "$v" ;; esac
}
BEFORE_VERSION="$(plist_version "$DEST/Talos.app")"
# The app is updated and healthy; the INSTALLED Chronos (the copy in ~/.local/share/chronos) follows the new checkout. refresh-live.sh always
# exits 0: a Chronos that was not refreshed never undoes or fails the update, and it never changes the result file (already written).
chronos_refresh() {
  local script="$CHECKOUT/apps/chronos/refresh-live.sh"
  [ -f "$script" ] && [ ! -L "$script" ] || return 0
  # nobody reads this output (it goes to the apply log): the scheduler must not mark an old-clone notice as told
  CHRONOS_OLD_CLONE_UNSEEN=1 "$BASH_BIN" "$script" </dev/null || true
  return 0
}
# The same for this Mac's own relay (`talos-app relay-local`), which serves apps/relay/dist and apps/web/dist: the new tree's script builds both again
# and restarts it, only where one runs from this checkout. One line, always exit 0.
relay_refresh() {
  local script="$CHECKOUT/apps/relay/scripts/refresh-local.sh"
  [ -f "$script" ] && [ ! -L "$script" ] || return 0
  "$BASH_BIN" "$script" </dev/null || true
  return 0
}
# Whether the new app is in place: known from the bundle itself, so a swap stopped in the middle of install.sh (after its rename,
# before it returned) is still rolled back, never left as a new app on old code.
installed_new() {
  [ "$INSTALLED" = 1 ] && return 0
  local now; now="$(plist_version "$DEST/Talos.app")"
  [ -n "$NEWV" ] && [ "$now" = "$NEWV" ] && [ "$now" != "$BEFORE_VERSION" ]
}
# Every process running from the installed app's own executable, by its full path: nothing else is ever signalled.
app_pids() {
  local exe="$DEST/Talos.app/Contents/MacOS/Talos"
  "$PS" -axo pid=,comm= 2>/dev/null | "$AWK" -v e="$exe" '{ p = $1; sub(/^[ \t]*[0-9]+[ \t]+/, ""); if ($0 == e) print p }'
}
# While the swap waits for the report: true once the new app's process is gone for GONE_WAIT looks in a row, a second apart. It crashed or was
# ended: nothing opens it again during an update, so no report can come. A slow or hanging app still has a process and keeps the whole wait.
# Not when the owner quit it (it leaves run/app-quit), not when the list of processes can't be read, and only when this look has found the app
# before (the old one before the swap, or the new one): a path it can't match is no crash.
GONE_WAIT=30 GONE=0 SEEN="$(app_pids)" QUIT_MARK="${RESULT%/*}/../run/app-quit" QUIT_WAS=""
new_app_gone() {
  local all quit; all="$("$PS" -axo pid= 2>/dev/null)" || all=""
  if [ -n "$(app_pids)" ]; then SEEN=1 GONE=0; return 1; fi
  quit="$("$HEAD" -c 64 "$QUIT_MARK" 2>/dev/null)"
  if [ -z "$all" ] || [ -z "$SEEN" ] || { [ -n "$quit" ] && [ "$quit" != "$QUIT_WAS" ]; }; then GONE=0; return 1; fi
  GONE=$((GONE + 1))
  [ "$GONE" -ge "$GONE_WAIT" ]
}
# A new app that hangs would not quit when install.sh --rollback asks it to: it is stopped first (TERM, 10 s, then KILL).
stop_new_app() {
  local pids i
  pids="$(app_pids)"
  [ -n "$pids" ] || return 0
  say "stopping the new app (pid $(echo $pids))"
  kill -TERM $pids 2>/dev/null || true
  for i in $("$SEQ" 1 20); do [ -z "$(app_pids)" ] && return 0; "$SLEEP" 0.5; done
  pids="$(app_pids)"
  [ -z "$pids" ] || kill -KILL $pids 2>/dev/null || true
  for i in $("$SEQ" 1 10); do [ -z "$(app_pids)" ] && return 0; "$SLEEP" 0.5; done
  return 0
}
# After the swap: the new app stopped, the kept previous app back (install.sh --rollback), the checkout back, the result, then the
# previous app opened (it posts the line). A rollback that fails leaves the checkout with the installed app and the kept copy.
roll_back() {  # roll_back <reason> [why for the result, default unhealthy] [the line to say instead of the health line]
  local rb why="${2:-unhealthy}"
  DONE=1
  kit_current_back
  say "${3:-the new app did not report healthy ($1); putting the previous one back}" >&2
  stop_new_app
  "$BASH_BIN" "$CHECKOUT/apps/desktop/scripts/install.sh" --rollback --dest "$DEST" --no-open </dev/null
  rb=$?
  if [ "$RESUME" = 1 ]; then   # nobody else is left to try: what counts is which app is in place now
    if new_in_place; then
      [ "$rb" != 0 ] || rb=3   # the kept copy was this same version (the owner had installed it again): nothing went back
    elif [ -n "$(plist_version "$DEST/Talos.app")" ]; then rb=0; fi
    if [ "$rb" != 0 ]; then
      say "install.sh --rollback failed (exit $rb)" >&2
      "$OPEN" "$DEST/Talos.app" || true
      case "$rb" in 3|4|10) give_up ;; *) try_later ;; esac   # nothing kept, or not a Talos this Mac may go back to: no later try changes that
    fi
  fi
  if [ "$rb" != 0 ]; then
    result false rollback_failed false
    say "install.sh --rollback failed (exit $rb); the previous app is still kept beside it" >&2
  elif put_back; then result false "$why" true
  else result false "$why" false; fi
  "$OPEN" "$DEST/Talos.app" || true
}
# Stopped at any point: a report already written means the new app came up (never rolled back then); a new app in place without
# one is rolled back; otherwise nothing was swapped and only the checkout goes back.
FOLDERS_DONE=0   # 1: follow_folders came to its end, and has said what it had to say
KEEP_NEW=0   # 1: the new app is in place and healthy; what is left (the agent folders) never brings the old one back
on_stop() {
  [ "$DONE" = 1 ] && return 0
  if [ "$KEEP_NEW" = 1 ] || { installed_new && [ -n "$HEALTH" ] && [ -s "$HEALTH" ]; }; then
    DONE=1
    # the agent folders had their turn cut short, or never got it: said, never silent
    if [ "$FOLDERS_DONE" = 0 ] && folders_due; then folders_warn "was brought up to the new kit release: the update was stopped first"; fi
    result true; return 0
  fi
  if installed_new; then roll_back stopped; else fail_back stopped; fi
  exit 21
}
trap on_stop EXIT
# The sealed kit release of the new tree, before the app is quit or swapped: every SDK thread starts from `current` (worker-hook.ts checkRelease), so
# no new app should start without one. An update moves forward on purpose, hence --activate. A kit problem NEVER blocks the update (a blocked updater
# can never deliver the fix): it is said in one line here, written to the result as kit_warning, and the update goes on. The bridge tells the owner
# how to install the kit when it is really missing. Before ensure moves `current`, its target is kept: fail_back and roll_back put it back.
[ "$RESUME" = 1 ] || "$RM" -f "$KIT_PREV_FILE"   # never the note of an earlier update
KIT_WARNING="" KIT_READY="" FOLDERS_SCRIPT="$CHECKOUT/kit/scripts/talos-update.py"   # KIT_READY: the python3, once ensure_kit has made or found the release
kit_warn() {  # kit_warn <one line>: the log line and the result's extra field (one line, nothing that would break the JSON)
  local w="${1%%$'\n'*}"
  w="$(printf '%s' "$w" | LC_ALL=C "$TR" -cd ' !#-[]-~' | "$HEAD" -c 300)"   # printable ASCII only (no quote, no backslash): a cut can never split a character
  say "kit: $w" >&2
  KIT_WARNING="$(printf '%s' "${KIT_WARNING:+$KIT_WARNING; }$w" | "$HEAD" -c 600)"   # one field, whatever number of steps had something to say
  RESULT_EXTRA=",\"kit_warning\":\"$KIT_WARNING\""
}
ensure_kit() {
  local py out script="$CHECKOUT/kit/scripts/plugin-release.py" vendor prev
  py="$(kit_python)" || py=""
  if [ -z "$py" ]; then kit_warn "no python3 for the kit release"; return 0; fi
  if [ ! -f "$script" ] || [ -L "$script" ]; then kit_warn "the new tree has no kit/scripts/plugin-release.py"; return 0; fi
  vendor="$(kit_py "$py" -I -B "$script" paths 2>/dev/null </dev/null | "$SED" -n 's/^vendor=//p')"
  if [ -n "$vendor" ]; then
    if [ -L "$vendor/current" ]; then prev="$(readlink "$vendor/current")"; else prev=none; fi
    [ -n "$prev" ] || prev=none
    KIT_PY="$py" KIT_RELINK_SCRIPT="$script" KIT_VENDOR="$vendor" KIT_PREV="$prev"
    ( umask 077; printf '%s\n' "$prev" > "$KIT_PREV_FILE" ) 2>/dev/null || true   # for --resume, which starts without KIT_PREV
  fi
  out="$(kit_py "$py" -I -B "$script" ensure --source "$CHECKOUT/kit" --activate </dev/null 2>&1)" \
    || { kit_warn "the sealed kit release could not be made: $out"; return 0; }
  case "$out" in
    *"sealed with other content"*) kit_warn "$(printf '%s\n' "$out" | "$GREP" -m1 'sealed with other content')" ;;   # also when current was moved (the note is then on stderr, after the change line)
    *) say "$out" ;;
  esac
  KIT_READY="$py"
}
# hooks/ and scripts/ of an agent folder follow `current`, but the Talos files inside the folder, its hook list, its migrations and its .talos-version
# do not: the new tree's talos-update.py brings every known agent folder up to the release `current` names (each one that fails is undone and named in
# this log). Only once the new app is there to stay, so a rolled back update never touched a folder. The app gives no TALOS_APP_HOME (HardenedGit.scriptEnv),
# so it is read from --result, which is <app home>/auto-update/result.json. A problem is a kit_warning, never a failed update.
folders_due() { [ -n "$KIT_READY" ] && [ -f "$FOLDERS_SCRIPT" ] && [ ! -L "$FOLDERS_SCRIPT" ]; }
# The app tells these from a problem of the kit release itself by how they begin (AutoUpdate.foldersWarningStart), and has its own line for them.
folders_warn() { kit_warn "not every agent folder $1"; }
follow_folders() {
  local home="${TALOS_APP_HOME:-}" d
  folders_due || return 0
  d="$("$DIRNAME" "$RESULT")"
  if [ -z "$home" ] && [[ "$d" = /*/auto-update ]]; then home="${d%/auto-update}"; fi
  kit_py ${home:+"TALOS_APP_HOME=$home"} TALOS_UPDATE_STEP_TIMEOUT=120 "$KIT_READY" -I -B "$FOLDERS_SCRIPT" folders </dev/null \
    || folders_warn "could be brought up to the new kit release; the lines above in the update log say which and what to run"
}
if [ "$RESUME" = 1 ]; then
  SWAP_DIR="$("$DIRNAME" "$RESULT")"
  # started every five minutes: a swap that runs decides itself, and one guard is enough (-ww: with no terminal ps cuts long lines)
  swap_runs() { "$PS" -axww -o pid=,command= 2>/dev/null | "$AWK" -v r="--result $RESULT" '/auto-update-apply\.sh (--env-cleaned )?--swap/ && index($0, r) && !index($0, "--resume") { f = 1 } END { exit !f }'; }
  guard_runs() {
    local p; p="$("$HEAD" -n 1 "$SWAP_DIR/swap-guard.pid" 2>/dev/null)"
    [[ "$p" =~ ^[0-9]+$ ]] && [ "$p" != "$$" ] || return 1
    case "$("$PS" -ww -p "$p" -o command= 2>/dev/null)" in *"--result $RESULT "*--resume*) return 0 ;; esac
    return 1
  }
  if swap_runs || guard_runs; then exit 0; fi
  # seen by the app (AutoUpdater.guardAlive): while this runs, an app that opens does not put the checkout back at the same time
  ( umask 077; echo "$$" > "$SWAP_DIR/swap-guard.pid" ) 2>/dev/null || true
  resume_over() { "$RM" -f "$SWAP_DIR/$RESUME_FILE" "$SWAP_DIR/swap-guard.pid" "$SWAP_DIR/swap-guard.tries"; exit "$1"; }
  # ended: this swap wrote its result, or the app settled the update itself and removed its record. A swap whose own way back failed has not
  # ended while nobody has read that: the new app does as soon as it can start.
  settled() {
    [ -f "$SWAP_DIR/pending.json" ] || return 0
    [ -s "$RESULT" ] && ! "$GREP" -q '"why":"rollback_failed"' "$RESULT"
  }
  tries="$("$HEAD" -n 1 "$SWAP_DIR/swap-guard.tries" 2>/dev/null)"
  [[ "$tries" =~ ^[0-9]{1,3}$ ]] || tries=0
  [ "$tries" = 0 ] || [ "$HEALTH_WAIT" -le 60 ] || HEALTH_WAIT=60   # it had its long wait the first time
  # The previous app is not back (a full disk, another install at work): this file stays, so the timer tries again. A try that cannot be counted (the
  # disk is full) still ends: a day after the swap.
  try_later() {
    "$RM" -f "$ZIP"   # nothing installs it any more, and it makes room
    if [ $((tries + 1)) -lt "$RESUME_TRIES" ]; then
      if ( umask 077; echo "$((tries + 1))" > "$SWAP_DIR/swap-guard.tries" ) 2>/dev/null \
        || [ -n "$("$FIND" "$SWAP_DIR/$RESUME_FILE" -mtime -1 2>/dev/null)" ]; then
        say "the previous app is not back yet; trying again in five minutes" >&2
        "$RM" -f "$SWAP_DIR/swap-guard.pid"
        exit 22
      fi
    fi
    give_up
  }
  # No app will start to say this one, so the app that is there is run for its one fixed line (UpdateGaveUp.swift). Only a copy signed by this
  # team whose sealed Info.plist knows the mode: an older one would start as the whole app. 60 s each at most; it changes nothing here.
  tell_owner() {
    local c p n req="=anchor apple generic and identifier \"app.talos.desktop\" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"$TEAM\""
    "$RM" -f "$SWAP_DIR/gave-up"; ( umask 077; : > "$SWAP_DIR/gave-up" ) 2>/dev/null   # the app speaks only with this mark there
    for c in "$DEST/Talos.app" "$DEST/.Talos.app.old" "$DEST/.Talos.app.previous"; do
      [ -d "$c" ] && [ ! -L "$c" ] && "$CODESIGN" --verify --strict -R "$req" "$c" >/dev/null 2>&1 || continue
      [ "$(/usr/libexec/PlistBuddy -c 'Print :TalosUpdateGaveUpLine' "$c/Contents/Info.plist" 2>/dev/null)" = true ] || continue
      /usr/bin/env -i HOME="${HOME:-}" PATH="$TOOL_PATH" "$c/Contents/MacOS/Talos" --update-gave-up </dev/null >/dev/null 2>&1 &
      p=$! n=0
      while kill -0 "$p" 2>/dev/null && [ "$n" -lt 60 ]; do "$SLEEP" 1; n=$((n + 1)); done
      kill -KILL "$p" 2>/dev/null
      wait "$p" 2>/dev/null && return 0 || say "$c could not send the line for the owner (exit $?)" >&2
    done
    say "the owner could not be told in the chat" >&2
  }
  give_up() {
    say "giving up: the previous app could not be put back" >&2
    result false rollback_failed false
    tell_owner
    resume_over 22
  }
  # install.sh's own lock (one install or rollback at a time in this folder). One from before the Mac started has no owner any more, whatever
  # process has its number now.
  APP_LOCK="$DEST/.Talos.app.lock"
  boot="$(/usr/sbin/sysctl -n kern.boottime 2>/dev/null | "$SED" -n 's/^{ sec = \([0-9]*\).*/\1/p')"
  for l in "$APP_LOCK" "$APP_LOCK.takeover"; do
    made="$("$STAT" -f %m "$l" 2>/dev/null)"
    if [[ "$boot" =~ ^[0-9]+$ ]] && [[ "$made" =~ ^[0-9]+$ ]] && [ "$made" -lt "$boot" ]; then "$RM" -rf "$l"; fi
  done
  new_in_place() { [ "$(plist_version "$DEST/Talos.app")" = "$NEWV" ]; }
  # what a swap still does once the new app is healthy. The app settles the moment it is, so no result is owed then.
  after_update() {
    ensure_kit
    follow_folders
    "$RM" -f "$KIT_PREV_FILE"
    settled || result true
    [ "$ARCHIVE" != 1 ] || drop_previous || true
    chronos_refresh
    relay_refresh
    say "updated"
    resume_over 0
  }
  leave_settled() { if [ ! -s "$RESULT" ] && new_in_place; then after_update; fi; resume_over 0; }
  # no code folder (cut between the two renames of a swap or of a way back): whatever the records say, one whole folder comes first, the
  # one that fits the app that is in place
  if [ "$ARCHIVE" = 1 ] && [ ! -e "$CHECKOUT" ] && [ ! -L "$CHECKOUT" ]; then
    if new_in_place; then code_forward || say "could not move $NEXT into place" >&2
    else code_back || try_later; fi
  fi
  settled && leave_settled
  # no Talos.app (killed between the two renames of install.sh), or one whose version cannot be read (cut while it was written): a kept copy
  # takes its place, the previous version first
  if [ -z "$(plist_version "$DEST/Talos.app")" ]; then
    kept=""
    for c in "$DEST/.Talos.app.old" "$DEST/.Talos.app.previous"; do
      [ -d "$c" ] && [ ! -L "$c" ] || continue
      v="$(plist_version "$c")"
      if [ -n "$v" ] && [ "$v" != "$NEWV" ]; then kept="$c"; break; fi
      [ -z "$v" ] || [ -n "$kept" ] || kept="$c"
    done
    if [ -n "$kept" ]; then
      "$MKDIR" "$APP_LOCK" 2>/dev/null || { say "an install or a rollback holds $APP_LOCK" >&2; try_later; }
      echo "$$" > "$APP_LOCK/pid"
      trap '"$RM" -rf "$APP_LOCK"' EXIT
      if [ -e "$DEST/Talos.app" ] || [ -L "$DEST/Talos.app" ]; then "$RM" -rf "$DEST/.Talos.app.damaged"; "$MV" "$DEST/Talos.app" "$DEST/.Talos.app.damaged"; fi
      if "$MV" "$kept" "$DEST/Talos.app"; then say "put $kept back as Talos.app"; else say "could not put $kept back as Talos.app" >&2; try_later; fi
      "$RM" -rf "$APP_LOCK"; trap - EXIT
    else
      say "there is no whole Talos.app and no kept copy" >&2; give_up
    fi
  fi
  "$SLEEP" "$RESUME_PAUSE"   # the app may be starting at login by itself: never a second open
  if ! new_in_place; then
    # the old app: it finds pending.json with no swap at work, puts the checkout back and tells the owner (AutoUpdate.settle)
    say "the update to $NEWV was cut short before the new app was in place; opening the app that is there"
    kit_prev_load; kit_current_back
    # an archive folder is put back here too: the app that opens may find no code folder otherwise (cut between two renames)
    if [ "$ARCHIVE" = 1 ] && { [ ! -e "$CHECKOUT" ] || [ "$(folder_commit "$CHECKOUT")" = "$COMMIT" ]; }; then code_back || try_later; fi
    [ -n "$(app_pids)" ] || "$OPEN" "$DEST/Talos.app" || true
    resume_over 0
  fi
  INSTALLED=1
  if [ "$ARCHIVE" = 1 ]; then
    # the new app is in place, so the folder must be the new release: moved in if the swap never got there, and what was carried over
    # completed; STAGE tells a rollback from here what there is to undo
    if [ ! -e "$CHECKOUT" ]; then code_forward || say "could not move $NEXT into place" >&2
    elif [ "$(folder_commit "$CHECKOUT")" != "$COMMIT" ]; then archive_move_in || say "could not move $NEXT into place" >&2
    elif previous_ours; then carry_over "$PREV" "$CHECKOUT" || true; fi
    if previous_ours; then STAGE=2 HAD_OLD=1; fi
  fi
  say "the update to $NEWV was cut short after the new app was in place; waiting for its healthy report"
  [ -n "$(app_pids)" ] || "$OPEN" "$DEST/Talos.app" || true
  waited=0
  until [ -s "$HEALTH" ]; do
    settled && leave_settled
    if [ "$waited" -ge "$HEALTH_WAIT" ]; then
      new_in_place || resume_over 0   # the owner has installed another version meanwhile: that one stays
      kit_prev_load
      roll_back "no report in ${HEALTH_WAIT}s after a restart"
      resume_over 22
    fi
    "$SLEEP" 1
    waited=$((waited + 1))
  done
  after_update
fi
timed kit ensure_kit
# the app is this version already (installed by hand): only its code was missing. The app restarts the agent and runs --cleanup or --restore.
if [ "$MODE" = move-in ]; then DONE=1; result true; exit 0; fi
# The app already ran --check-only on this very zip (--checked-sha256): install.sh is told, so it checks the copy it moves in and not the unpacked one
# as well. Only an install.sh that knows the flag: the script is the new release's, and one without it would stop there.
INSTALL_SH="$CHECKOUT/apps/desktop/scripts/install.sh" SAY_CHECKED=()
if [ "$ARCHIVE" = 1 ] && [ "$CHECKED" = "$PIN" ] && "$GREP" -q '^ *--checked-sha256) ' "$INSTALL_SH"; then SAY_CHECKED=(--checked-sha256 "$PIN"); fi
if [[ "$APP_SEAL" =~ ^[0-9a-f]{64}$ ]] && "$GREP" -q '^ *--app-seal) ' "$INSTALL_SH"; then SAY_CHECKED+=(--app-seal "$APP_SEAL"); fi
timed install "$BASH_BIN" "$INSTALL_SH" --from-release "$ZIP" --sha256 "$PIN" --team "$TEAM" --dest "$DEST" --no-relay-wait ${SAY_CHECKED[@]+"${SAY_CHECKED[@]}"} </dev/null
rc=$?
if [ "$rc" = 0 ]; then
  INSTALLED=1
  if [ -n "$HEALTH" ]; then
    waited=0 QUIT_WAS="$("$HEAD" -c 64 "$QUIT_MARK" 2>/dev/null)"   # the old app's own quit for this swap, when it is still there
    until [ -s "$HEALTH" ]; do
      if [ "$waited" -ge "$HEALTH_WAIT" ]; then roll_back "no report in ${HEALTH_WAIT}s"; exit 22; fi
      if new_app_gone && [ ! -s "$HEALTH" ]; then roll_back "it ended ${GONE_WAIT}s ago"; exit 22; fi
      "$SLEEP" 1
      waited=$((waited + 1))
    done
  fi
  KEEP_NEW=1
  follow_folders
  FOLDERS_DONE=1
  "$RM" -f "$KIT_PREV_FILE"   # the update stays: nothing may put the kit back any more
  result true
  DONE=1
  # the folder before this one goes only now, with the new app's healthy report in hand
  [ "$ARCHIVE" != 1 ] || [ -z "$HEALTH" ] || drop_previous || true
  chronos_refresh
  relay_refresh
  say "updated"
  exit 0
fi
case "$rc" in 2) why=location ;; 3|6) why=not_quit ;; 8) why=relay ;; 9) why=app_check ;; 10) why=identity ;; 11) why=no_space ;; *) why=install ;; esac
# install.sh can stop AFTER it put the new app in place (its last step, opening the new app, failing is one way): then the app and the
# checkout go back together, the same rollback as any later failed step, never a new app left on the old checkout.
if installed_new; then
  roll_back "install.sh stopped (exit $rc)" "$why" "install.sh stopped (exit $rc) after the new app was in place; putting the previous app and the checkout back" >&2
  exit 21
fi
say "install.sh stopped (exit $rc); putting the checkout back" >&2
fail_back "$why"
# install.sh may have quit Talos before it failed: the old copy is in place, so open it again (the result is already written).
running="$("$OSASCRIPT" -e 'application id "app.talos.desktop" is running' 2>/dev/null || echo false)"
if [ -d "$DEST/Talos.app" ] && [ "$running" != true ]; then "$OPEN" "$DEST/Talos.app" || true; fi
exit 21
