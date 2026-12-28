#!/usr/bin/env bash
# Tests Resources/python-agent/python3 and git (the agent's python3, pip3 and git on a Mac without Apple's developer tools) with a stand-in
# interpreter, in a folder whose path has spaces: scripts pass through untouched, venv, ensurepip and pip are refused.
set -uo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$HERE/Resources/python-agent"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/talos-pyagent-test-XXXXXX")"; trap 'rm -rf "$T"' EXIT
P="$T/Application Support/app home/python"
mkdir -p "$P/bin" "$P/agent-bin" "$T/none"
# this machine stands for a Mac without the tools: its own python would get the call
printf '#!/bin/sh\nexit 2\n' > "$T/none/xcode-select"; chmod +x "$T/none/xcode-select"; export PATH="$T/none:/usr/bin:/bin"
cp "$SRC/python3" "$SRC/refusal.txt" "$P/agent-bin/"
ln -s python3 "$P/agent-bin/pip3"
ln -s python3 "$P/agent-bin/python3.12"
# the stand-in says what it was given and what came on its input, and ends as it is told
cat > "$P/bin/python3" <<'PY'
#!/bin/sh
printf '[%s]' "$@"; echo
cat
exit ${STAND_IN_EXIT:-0}
PY
chmod +x "$P/bin/python3" "$P/agent-bin/python3"
W="$P/agent-bin/python3"

out="$(echo from-stdin | STAND_IN_EXIT=7 PATH="$P/agent-bin:$PATH" python3 -u 'a b.py' '' -m pip 2>&1)"; rc=$?
[ "$rc" = 7 ] && [ "$out" = "[-u][a b.py][][-m][pip]
from-stdin" ] && ok "a script keeps its arguments, input and exit code (found on PATH)" || bad "pass-through (exit $rc): $out"
for line in "-m venvx" "-c pass -m pip" "-W ignore -X dev s.py" "-mjson.tool" "-- -m" "- -m pip" "-V"; do
  out="$("$W" $line </dev/null 2>&1)"; rc=$?
  [ "$rc" = 0 ] && case "$out" in "["*) true ;; *) false ;; esac && ok "passed on: $line" || bad "not passed on ($rc): $line: $out"
done
for line in "-m venv .venv" "-m ensurepip" "-m pip install x" "-mpip list" "-I -m venv .venv" "-Im venv x" "-BImpip" "-W ignore -m pip" "-Wignore -X utf8 -m venv x" "--check-hash-based-pycs never -m pip"; do
  out="$("$W" $line </dev/null 2>&1)"; rc=$?
  [ "$rc" = 1 ] && [ "$out" = "$(cat "$SRC/refusal.txt")" ] && ok "refused: $line" || bad "not refused ($rc): $line: $out"
done
out="$("$P/agent-bin/python3.12" -m venv x 2>&1)"; rc=$?
[ "$rc" = 1 ] && ok "python3.12 is the wrapper too" || bad "python3.12 ($rc): $out"
out="$("$P/agent-bin/pip3" install x 2>&1)"; rc=$?
[ "$rc" = 1 ] && [ "$out" = "$(cat "$SRC/refusal.txt")" ] && ok "pip3 is refused" || bad "pip3 ($rc): $out"
STAND_IN="$P/bin/python3"; printf '#!/bin/sh\nkill -TERM $$\n' > "$STAND_IN"
"$W" s.py 2>/dev/null; rc=$?
[ "$rc" = 143 ] && ok "a signal is the interpreter's own" || bad "signal exit $rc"
# the way it names agrees with the kit's guard (download, show the user, then run) and writes only in the session's own folder, so it
# also works with the sandbox on: no script is run at all, and nothing goes into the home folder
TEXT="$(cat "$SRC/refusal.txt")"
case "$TEXT" in *'install.sh'*|*'| sh'*|*'$HOME'*) bad "the refusal runs a script or writes in the home folder" ;; *) ok "no install script, nothing in the home folder" ;; esac
case "$TEXT" in *'curl '*'show the user'*'tar -xzf'*) ok "download, show the user, then run" ;; *) bad "the refusal does not show the download before it is run" ;; esac
case "$TEXT" in *'UV_PYTHON_INSTALL_DIR="$PWD/'*) ok "uv's python goes in the folder" ;; *) bad "uv's python would go in the home folder" ;; esac
[ "$(wc -l < "$SRC/refusal.txt" | tr -d ' ')" = 2 ] && ok "the refusal is two lines" || bad "the refusal is not two lines"
# git: a real one behind it gets the call, Apple's stub (named by the test) never runs without the tools, and none is said in one line
G="$T/g"; mkdir -p "$G/stub" "$G/real" "$G/tools" "$G/none"; cp "$SRC/git" "$P/agent-bin/git"
printf '#!/bin/sh\n: > "%s/ran"\n' "$G" > "$G/stub/git"; ln "$G/stub/git" "$G/stub/make"; ln -s git "$P/agent-bin/make"; printf '#!/bin/sh\nprintf "[%%s]" "$@"; exit 3\n' > "$G/real/git"
printf '#!/bin/sh\nexit 0\n' > "$G/tools/xcode-select"; printf '#!/bin/sh\nexit 2\n' > "$G/none/xcode-select"; chmod +x "$G"/*/*
g() { TALOS_TEST_SHIM_GIT="$G/stub/git" PATH="$P/agent-bin:$1" /bin/sh -c 'git log "a b"' 2>&1; }
out="$(g "$G/none:$G/stub:$T/other/agent-bin")"; rc=$?
[ "$rc" = 127 ] && case "$out" in "git isn't installed on this Mac"*) true ;; *) false ;; esac && [ ! -e "$G/ran" ] && ok "git: with no tools one line, and the stub never ran" || bad "git with no tools ($rc): $out"
out="$(g "$G/none:$G/stub:$G/real")"; rc=$?
[ "$rc" = 3 ] && [ "$out" = "[log][a b]" ] && [ ! -e "$G/ran" ] && ok "git: another git behind the stub gets the call" || bad "git behind the stub ($rc): $out"
g "$G/tools:$G/stub" >/dev/null; [ -e "$G/ran" ] && ok "git: once the tools are there, Apple's own" || bad "git with the tools did not run"
rm -f "$G/ran"
out="$(TALOS_TEST_SHIM_GIT="$G/stub/git" PATH="$P/agent-bin:$G/none:$G/stub" /bin/sh -c 'make all' 2>&1)"; rc=$?
[ "$rc" = 127 ] && [ ! -e "$G/ran" ] && case "$out" in "make isn't installed"*) true ;; *) false ;; esac && ok "make: the same, under its own name" || bad "make ($rc): $out"
printf '#!/bin/sh\necho own "$@"\n' > "$G/real/python3"; chmod +x "$G/real/python3"
[ "$(PATH="$PATH:$G/real" "$W" -m venv x)" = "own -m venv x" ] && ok "python3: the person's own gets the call" || bad "python3: the person's own did not get the call"
# a login shell puts the stubs in front; what Claude Code runs before each command (env.sh) puts the stand-ins there again
[ "$(TALOS_PYTHON="$P/bin/python3" PATH="$G/stub:$P/agent-bin" /bin/sh -c '. "$1"; command -v make' sh "$SRC/env.sh")" = "$P/agent-bin/make" ] && ok "env.sh: the stand-ins come first" || bad "env.sh"
[ $fail = 0 ] && echo "python-agent-test: all passed" || { echo "python-agent-test: FAILED" >&2; exit 1; }
