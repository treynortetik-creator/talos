# shellcheck shell=bash
# Source this file: it gives `talos_py` and `talos_git`, the only way kit shell scripts find python3 and git.
#
# Why: on a Mac without Apple's command line tools /usr/bin/python3 and /usr/bin/git are stubs, and RUNNING one opens the
# "install the developer tools?" dialog. So nothing here runs a candidate to test it; it only looks at paths.
#
#   talos_py             prints the python3 to use and returns 0, or prints nothing and returns 1 (there is none).
#                        TALOS_PYTHON (the Mac app's bundled python3, an absolute path) wins when it is executable.
#                        Otherwise `command -v python3`, unless that is the stub (see talos_is_shim).
#   talos_git [DIR]      the same for git; it also needs a `.git` in DIR (default: the current folder), because the
#                        tarball the app unpacks has none and a stub or real git would only fail there.
#   talos_is_shim PATH   true when PATH is /usr/bin/python3 or /usr/bin/git on a Mac with no command line tools.
#   talos_use_python, talos_use_git   make the words `python3` and `git` in the rest of a script mean the above (see the end).
#
# Test seams (tests only): TALOS_TEST_SHIM_PYTHON and TALOS_TEST_SHIM_GIT name the stub path instead of /usr/bin/...
# Keep the sh form in sync with ch_find_py in apps/chronos/bin/chronos-deadline.sh (inlined also in chronos-notify and refresh-live.sh) and apps/bridge/src/talos-python.ts.

talos_is_shim() {
  local s
  for s in "${TALOS_TEST_SHIM_PYTHON:-/usr/bin/python3}" "${TALOS_TEST_SHIM_GIT:-/usr/bin/git}"; do
    # the same file, whatever the spelling: a link to it (/usr/local/bin/python3) or /usr/bin//python3. -ef only compares inodes; nothing runs.
    if [ "$1" = "$s" ] || [ "$1" -ef "$s" ]; then
      [ "$(uname)" = Darwin ] || return 1
      # on a Mac the stub is real only with the tools installed; no xcode-select to ask counts as the stub
      command -v xcode-select >/dev/null 2>&1 && xcode-select -p >/dev/null 2>&1 && return 1
      return 0
    fi
  done
  return 1
}

talos_py() {
  local p="${TALOS_PYTHON:-}"
  if [ -f "$p" ] && [ -x "$p" ]; then printf '%s\n' "$p"; return 0; fi
  p="$(command -v python3 2>/dev/null)" || return 1
  case "$p" in /*) ;; *) p="$(type -P python3 2>/dev/null)" ;; esac   # a function of this name (talos_use_python) is not a program
  [ -n "$p" ] || return 1
  talos_is_shim "$p" && return 1
  printf '%s\n' "$p"
}

# the first git program on PATH, passing over the Talos app's own stand-in (agent-bin/git: it only says that git isn't installed, or
# hands over to a git found here anyway). `type -aP` looks at files only, never at a function of this name (talos_use_git).
talos_path_git() {
  local p
  while IFS= read -r p; do
    case "$p" in */agent-bin/git) ;; /*) printf '%s\n' "$p"; return 0 ;; esac
  done <<< "$(type -aP git 2>/dev/null)"
  return 1
}

talos_git() {
  local p
  [ -e "${1:-.}/.git" ] || return 1
  p="$(talos_path_git)" || return 1
  talos_is_shim "$p" && return 1
  printf '%s\n' "$p"
}

# talos_use_python / talos_use_git: make the plain words `python3` and `git` mean the right program for the rest of a script, so a
# script needs one line instead of a rewrite of every call. After `. "$HERE/_talos_py.sh"; talos_use_python; talos_use_git`:
#   python3 ...   runs TALOS_PYTHON or the PATH's python3 (never the stub), or prints one line and returns 127 when there is none;
#   git ...       runs a real git, or returns 127 silently (a caller already treats a failed git as "not a repo"): the stub never runs.
# (A shell function is not exported: a script that runs another script gives that one its own line.)
talos_use_python() {
  [ -z "${TALOS_USE_PYTHON_DONE:-}" ] || return 0   # sourced again by a script this one sourced: keep the first pick
  TALOS_USE_PYTHON_DONE=1
  TALOS_PYBIN="$(talos_py)" || TALOS_PYBIN=""
  python3() {
    if [ -z "$TALOS_PYBIN" ]; then echo "talos: no python3 is available (the Talos app provides one; open it to finish setup)" >&2; return 127; fi
    "$TALOS_PYBIN" "$@"
  }
}

# talos_mac_network: for a script that downloads. curl, uv and pip read a proxy from the environment only, and a job that runs later has none:
# the one set by hand in the Mac's network settings is put there, unless one is named already. uv also trusts what the Mac trusts.
talos_mac_network() {
  export UV_SYSTEM_CERTS="${UV_SYSTEM_CERTS:-true}"
  [ -z "${HTTPS_PROXY:-}${https_proxy:-}${ALL_PROXY:-}${all_proxy:-}" ] && [ -x /usr/sbin/scutil ] || return 0
  local set url no
  set="$(/usr/sbin/scutil --proxy 2>/dev/null)" || return 0
  # two spaces: the top level only; the same names come again, deeper, for each network connection
  url="$(printf '%s\n' "$set" | awk '/^  HTTPSEnable : 1$/ { on = 1 } /^  HTTPSProxy : / { h = $3 } /^  HTTPSPort : / { p = $3 }
    END { if (on && h ~ /^[A-Za-z0-9.:_-]+$/) { if (h ~ /:/) h = "[" h "]"; print "http://" h ":" (p ? p : 80) } }')"
  [ -n "$url" ] || return 0
  no="$(printf '%s\n' "$set" | awk '/^  ExceptionsList / { l = 1; next } /^  }/ { l = 0 }
    l { sub(/^ *[0-9]+ : /, ""); sub(/^\*\./, "."); if ($0 !~ /[*\/, ]/) printf ",%s", $0 }')"
  export HTTPS_PROXY="$url" NO_PROXY="localhost,127.0.0.1$no${no_proxy:+,$no_proxy}${NO_PROXY:+,$NO_PROXY}"
  export no_proxy="$NO_PROXY" TALOS_MAC_PROXY="$url"
}

# talos_no_mac_proxy: true when the proxy in use is the one talos_mac_network put there; it goes, and what is downloaded from now on
# connects directly. ('*': Python and uv would else look the Mac's setting up themselves.) A proxy somebody named stays.
talos_no_mac_proxy() {
  [ -n "${TALOS_MAC_PROXY:-}" ] && [ "${HTTPS_PROXY:-}" = "$TALOS_MAC_PROXY" ] || return 1
  echo "it did not work through the Mac's proxy: once more without it" >&2
  unset HTTPS_PROXY TALOS_MAC_PROXY
  export NO_PROXY='*' no_proxy='*'
}

# talos_net CMD ARGS...: run a download; one that fails with the Mac's proxy runs once more without it.
talos_net() {
  local rc=0
  "$@" || rc=$?
  { [ "$rc" != 0 ] && talos_no_mac_proxy; } || return "$rc"
  "$@"
}

talos_use_git() {
  [ -z "${TALOS_USE_GIT_DONE:-}" ] || return 0
  TALOS_USE_GIT_DONE=1
  TALOS_GITBIN="$(talos_path_git)" || TALOS_GITBIN=""
  if [ -n "$TALOS_GITBIN" ] && talos_is_shim "$TALOS_GITBIN"; then TALOS_GITBIN=""; fi
  git() {
    [ -n "$TALOS_GITBIN" ] || return 127
    "$TALOS_GITBIN" "$@"
  }
}

# talos_source_commit DIR: the 40-hex commit of a source tree that has no .git (the release tarball the Talos app unpacks), read from
# DIR/.talos-commit or DIR/.talos-source.json (gitSha), then the same two files one folder up (DIR is the kit folder, the stamp
# sits at the source root). Prints it and returns 0, or prints nothing and returns 1. Reads files only; runs nothing.
talos_source_commit() {
  local d f v
  for d in "$1" "$1/.."; do
    f="$d/.talos-commit"
    # a regular file (not a link) of at most 64 bytes holding exactly one 40-hex commit id and a line end: nothing joined across lines
    if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f" | tr -d ' ')" -le 64 ] && [ "$(wc -l < "$f" | tr -d ' ')" -le 1 ]; then
      v="$(head -n 1 "$f" 2>/dev/null)"
      case "$v" in
        *[!0-9a-f]*) ;;
        *) if [ "${#v}" = 40 ]; then printf '%s\n' "$v"; return 0; fi ;;
      esac
    fi
    f="$d/.talos-source.json"
    if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f" | tr -d ' ')" -le 65536 ]; then
      v="$(sed -n 's/.*"gitSha"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' "$f" 2>/dev/null | head -n 1)"
      if [ -n "$v" ]; then printf '%s\n' "$v"; return 0; fi
    fi
  done
  return 1
}

# talos_source_short DIR: the short commit of a source tree for a stamp: git's own when DIR is in a clone and git is real, else the
# first 7 characters of what talos_source_commit reads, else "none" (the old word).
talos_source_short() {
  local v
  if { [ -e "$1/.git" ] || [ -e "$1/../.git" ]; } && v="$(git -C "$1" rev-parse --short HEAD 2>/dev/null)" && [ -n "$v" ]; then printf '%s\n' "$v"; return 0; fi
  if v="$(talos_source_commit "$1")"; then printf '%s\n' "$v" | cut -c1-7; return 0; fi
  printf 'none\n'
}
