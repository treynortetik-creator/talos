#!/usr/bin/env bash
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'chmod -R u+w "$SB" 2>/dev/null; rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
REALPY="$(command -v python3)"; [ -n "$REALPY" ] || { echo "no python3 to run this test with"; exit 2; }
REALPY="$("$REALPY" -I -c 'import sys; print(sys.executable)')"; [ -x "$REALPY" ] || { echo "no python3 to run this test with"; exit 2; }
ORIGPATH="$PATH"
FAKE="$SB/fake"; mkdir -p "$FAKE"
MARK="$FAKE/stub-ran"; USED="$FAKE/talos-python-used"
printf '#!/bin/sh\necho Darwin\n' > "$FAKE/uname"
printf '#!/bin/sh\nexit 2\n' > "$FAKE/xcode-select"
printf '#!/bin/sh\necho "$0 $*" >> "%s"\nexit 1\n' "$MARK" > "$FAKE/python3"
printf '#!/bin/sh\necho "$0 $*" >> "%s"\nexit 1\n' "$MARK" > "$FAKE/git"
printf '#!/bin/sh\necho used >> "%s"\nexec "%s" "$@"\n' "$USED" "$REALPY" > "$FAKE/app-python3"
chmod +x "$FAKE"/*
export PATH="$FAKE:$ORIGPATH"
export TALOS_TEST_SHIM_PYTHON="$FAKE/python3" TALOS_TEST_SHIM_GIT="$FAKE/git"
unset TALOS_PYTHON
clean(){ rm -f "$MARK" "$USED"; }
stub_ran(){ [ -e "$MARK" ]; }

# ---- 1. the helper
clean
( . "$KIT/scripts/_talos_py.sh"; ! talos_py >/dev/null; ! talos_git "$KIT" >/dev/null ) && ok "helper: with no TALOS_PYTHON the stub is no python and no git" || no "helper took the stub"
( . "$KIT/scripts/_talos_py.sh"; export TALOS_PYTHON="$FAKE/app-python3"; [ "$(talos_py)" = "$FAKE/app-python3" ] ) && ok "helper: TALOS_PYTHON wins" || no "helper ignored TALOS_PYTHON"
( . "$KIT/scripts/_talos_py.sh"; talos_use_python; talos_use_git; python3 -c 1 2>/dev/null; rc1=$?; git status >/dev/null 2>&1; rc2=$?; [ "$rc1" = 127 ] && [ "$rc2" = 127 ] ) && ok "helper: the words python3 and git mean none, not the stub" || no "python3/git shadows ran something"
SHA=0123456789abcdef0123456789abcdef01234567
# ---- 2. the launcher a restricted job runs
clean; printf 'print("hi")\n' > "$SB/hi.py"
out="$(bash "$KIT/scripts/talos-py.sh" "$SB/hi.py" 2>&1)"; rc=$?
{ [ "$rc" = 127 ] && ! stub_ran; } && ok "talos-py.sh: no python means exit 127 and one line, and the stub never ran" || no "talos-py.sh with no python (rc=$rc)" "$out"
out="$(TALOS_PYTHON="$FAKE/app-python3" bash "$KIT/scripts/talos-py.sh" "$SB/hi.py" 2>&1)"
{ [ "$out" = hi ] && [ -e "$USED" ] && ! stub_ran; } && ok "talos-py.sh: runs the script with TALOS_PYTHON" || no "talos-py.sh with TALOS_PYTHON" "$out"

# ---- 3. every hook command in the settings template
clean
A="$SB/agent"; mkdir -p "$A/hooks"
for s in $("$REALPY" -c '
import json,re,sys
d=json.load(open(sys.argv[1]))
print("\n".join(sorted({m.group(1) for g in d["hooks"].values() for e in g for h in e["hooks"] for m in [re.search(r"hooks/([A-Za-z0-9_.-]+\.py)", h.get("command",""))] if m})))' "$KIT/templates/dot-claude/settings.json"); do
  printf 'import sys\nopen(%s,"a").write("%s ran\\n")\nsys.stdin.read()\n' "'$SB/hook-ran'" "$s" > "$A/hooks/$s"
done
"$REALPY" - "$KIT/templates/dot-claude/settings.json" "$SB/hookcmds" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
n = 0
with open(sys.argv[2], "w") as out:
    for ev, gs in d["hooks"].items():
        for g in gs:
            for h in g["hooks"]:
                if "python3" in h.get("command", "") or "TALOS_PYTHON" in h.get("command", ""):
                    n += 1
                    open("%s.%d" % (sys.argv[2], n), "w").write(h["command"])
                    out.write("%s.%d\n" % (sys.argv[2], n))
PY
N=0; BADN=0; ATTENDED=0
while IFS= read -r f; do
  N=$((N+1)); cmd="$(cat "$f")"; rm -f "$SB/hook-ran"
  CLAUDE_PROJECT_DIR="$A" sh -c "$cmd" </dev/null >/dev/null 2>&1; rc=$?
  stub_ran && { no "hook command $N ran the stub" "$cmd"; BADN=$((BADN+1)); }
  [ -e "$SB/hook-ran" ] && { no "hook command $N ran its script with no python" "$cmd"; BADN=$((BADN+1)); }
  [ "$rc" = 0 ] || { no "hook command $N exits $rc with no python attended (a hook must fail open there)" "$cmd"; BADN=$((BADN+1)); }
  clean
done < "$SB/hookcmds"
[ "$N" -ge 20 ] && [ "$BADN" = 0 ] && ok "hooks: all $N commands run nothing, run no stub and fail open with no python, attended"
# unattended: the guards fail CLOSED (exit 2) when there is no python
for s in pre-tool-guard.py action-rules.py; do
  cmd="$("$REALPY" -c 'import json,sys; d=json.load(open(sys.argv[1])); print([h["command"] for g in d["hooks"]["PreToolUse"] for e in [g] for h in e["hooks"] if sys.argv[2] in h["command"]][0])' "$KIT/templates/dot-claude/settings.json" "$s")"
  CLAUDE_PROJECT_DIR="$A" TALOS_UNATTENDED=1 sh -c "$cmd" </dev/null >/dev/null 2>&1; rc=$?
  { [ "$rc" = 2 ] && ! stub_ran; } && ok "hooks: $s blocks (exit 2) unattended with no python, and runs no stub" || no "$s unattended with no python: rc=$rc" ""
  clean
done
cmd="$("$REALPY" -c 'import json,sys; d=json.load(open(sys.argv[1])); print([h["command"] for g in d["hooks"]["SessionStart"] for h in g["hooks"] if "session-start" in h["command"]][0])' "$KIT/templates/dot-claude/settings.json")"
APPH="$SB/app home/it's python"; mkdir -p "$APPH/bin" "$APPH/agent-bin"
cp "$FAKE/app-python3" "$APPH/bin/python3.12"; printf '#!/bin/sh\nexit 0\n' > "$APPH/agent-bin/python3"; chmod +x "$APPH/bin/python3.12" "$APPH/agent-bin/python3"
printf 'export PATH=/usr/bin:/bin:%q\n' "$APPH/agent-bin" > "$SB/snapshot.sh"
EF="$SB/env file"
AG="$SB/env-agent"; mkdir -p "$AG/memory"; cp -R "$KIT/hooks" "$AG/hooks"   # the shipped hooks, not the stand-ins in $A
start(){ ( cd "$AG" && printf '{"source":"%s","session_id":"p1"}' "$1" | CLAUDE_PROJECT_DIR="$AG" TALOS_PYTHON="$2" CLAUDE_ENV_FILE="$3" sh -c "$cmd" 2>&1 ); }
found(){ bash -c '. "$0"; [ -f "$1" ] && . "$1"; command -v python3' "$SB/snapshot.sh" "$1"; }
printf 'export KEPT=1' > "$EF"   # another hook's line, with no newline at its end
[ "$(found "$SB/no-such")" = /usr/bin/python3 ] && ok "env file: without it the snapshot's PATH finds Apple's python3" || no "control: snapshot" "$(found "$SB/no-such")"
rcs=""; for s in startup resume compact; do start "$s" "$APPH/bin/python3.12" "$EF" >/dev/null; rcs="$rcs$?"; done
[ "$rcs" = 000 ] && [ "$(found "$EF")" = "$APPH/agent-bin/python3" ] && ok "env file: python3 is the app's wrapper, in a path with spaces and a quote" || no "env file: python3 is not the wrapper ($rcs)" "$(cat "$EF")"
[ "$(grep -c agent-bin "$EF")" = 1 ] && grep -qx 'export KEPT=1' "$EF" && ok "env file: one line after three starts, the other hook's line kept" || no "env file: lines" "$(cat "$EF")"
out="$(start startup "$APPH/bin/python3.12" "")"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q hookSpecificOutput; } && ok "env file: with no CLAUDE_ENV_FILE the session starts as before" || no "no variable: rc=$rc" "$out"
out="$(start startup "$APPH/bin/python3.12" "$SB/no/such/folder/env")"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q hookSpecificOutput; } && ok "env file: one that cannot be written never fails the start" || no "unwritable: rc=$rc" "$out"
rm -f "$EF"; start startup "$FAKE/app-python3" "$EF" >/dev/null
[ ! -e "$EF" ] && ok "env file: a TALOS_PYTHON with no agent-bin beside it (a Mac with the tools, or one's own) writes nothing" || no "env file written without agent-bin" "$(cat "$EF")"
clean
# the guard hook the kit ships covers the app's python tree (<home>/python): written never, read freely
APPH="$SB/apphome"; mkdir -p "$APPH/python/lib"
for tool in Write Edit; do
  printf '{"tool_name":"%s","tool_input":{"file_path":"%s/python/lib/os.py"},"cwd":"/tmp"}' "$tool" "$APPH" | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" "$REALPY" "$KIT/hooks/pre-tool-guard.py" >/dev/null 2>&1; rc=$?
  [ "$rc" = 2 ] && ok "pre-tool-guard: $tool into <home>/python is refused" || no "pre-tool-guard let $tool into <home>/python through (rc=$rc)"
done
printf '{"tool_name":"Bash","tool_input":{"command":"echo x > %s/python/bin/python3"},"cwd":"/tmp"}' "$APPH" | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" "$REALPY" "$KIT/hooks/pre-tool-guard.py" >/dev/null 2>&1; rc=$?
[ "$rc" = 2 ] && ok "pre-tool-guard: a shell write into <home>/python is refused" || no "pre-tool-guard let a Bash write into <home>/python through (rc=$rc)"
printf '{"tool_name":"Bash","tool_input":{"command":"cat %s/python/lib/os.py"},"cwd":"/tmp"}' "$APPH" | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" "$REALPY" "$KIT/hooks/pre-tool-guard.py" >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && ok "pre-tool-guard: reading <home>/python is allowed" || no "pre-tool-guard refused a read of <home>/python (rc=$rc)"
mkdir -p "$APPH/python/bin" "$SB/sysbin"
printf '#!/bin/sh\nexit 0\n' > "$APPH/python/bin/python3.12"; ln -sf python3.12 "$APPH/python/bin/python3"
printf '#!%s\nprint(1)\n' "$APPH/python/bin/python3" > "$APPH/python/bin/pip3"; chmod +x "$APPH/python/bin/python3.12" "$APPH/python/bin/pip3"
printf '#!/bin/sh\nexit 0\n' > "$SB/sysbin/python3"; chmod +x "$SB/sysbin/python3"
guard_rc() { # guard_rc <command> <PATH> [TALOS_PYTHON]
  "$REALPY" -c 'import json,sys; print(json.dumps({"tool_name":"Bash","tool_input":{"command":sys.argv[1]},"cwd":"/tmp"}))' "$1" \
    | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" PATH="$2" TALOS_PYTHON="${3:-}" "$REALPY" "$KIT/hooks/pre-tool-guard.py" >/dev/null 2>&1; echo $?
}
APPPY="$APPH/python/bin/python3"
for c in "$APPPY -m pip install x" "$APPPY -mpip install x" "$APPPY -m ensurepip" "$APPH/python/bin/pip3 install x" "pip install --target $APPH/python/lib x" "pip3 install --prefix=$APPH/python x" "cd /tmp && $APPPY -m pip install x" "sudo $APPPY -m pip install x"; do
  [ "$(guard_rc "$c" "$SB/sysbin:$ORIGPATH")" = 2 ] && ok "pre-tool-guard refuses: $c" || no "pre-tool-guard let through: $c"
done
for c in "pip3 install requests" "python3 -m pip install x" "python3 -m ensurepip"; do
  [ "$(guard_rc "$c" "$APPH/python/bin:$SB/sysbin:$ORIGPATH" "$APPPY")" = 2 ] && ok "pre-tool-guard refuses, with the app's python first on PATH: $c" || no "pre-tool-guard let through, app python first: $c"
done
for c in "pip3 install requests" "python3 -m pip install x" "python3 -m venv .venv" "echo pipeline" "grep pip notes.txt"; do
  [ "$(guard_rc "$c" "$SB/sysbin:$ORIGPATH")" = 0 ] && ok "pre-tool-guard allows, no app python in play: $c" || no "pre-tool-guard refused: $c"
done
[ "$(guard_rc "python3 -m venv .venv" "$APPH/python/bin:$SB/sysbin:$ORIGPATH" "$APPPY")" = 0 ] && ok "pre-tool-guard allows a venv even with the app's python first" || no "pre-tool-guard refused a venv"
while IFS= read -r c; do
  [ -n "$c" ] || continue
  [ "$(guard_rc "$c" "$APPH/python/bin:$SB/sysbin:$ORIGPATH" "$APPPY")" = 2 ] && ok "pre-tool-guard refuses (app python first): $c" || no "pre-tool-guard let through, hidden: $c"
done <<'LIST'
if true; then python3 -m pip install x; fi
for i in 1 2; do python3 -m pip install x; done
LIST
while IFS= read -r c; do
  [ -n "$c" ] || continue
  [ "$(guard_rc "$c" "$SB/sysbin:$ORIGPATH" "")" = 2 ] && ok "pre-tool-guard refuses \$TALOS_PYTHON even with none set: $c" || no "pre-tool-guard let through: $c"
done <<'LIST'
$TALOS_PYTHON -m pip install x
LIST
mkdir -p "$SB/gitstubbin"; printf '#!/bin/sh\necho "$0 $*" >> "%s"\nexit 1\n' "$MARK" > "$SB/gitstubbin/git"; chmod +x "$SB/gitstubbin/git"
cp "$FAKE/uname" "$FAKE/xcode-select" "$SB/gitstubbin/"
gitguard() { # gitguard <command> <PATH> -> the guard's exit code and its words
  "$REALPY" -c 'import json,sys; print(json.dumps({"tool_name":"Bash","tool_input":{"command":sys.argv[1]},"cwd":"/tmp"}))' "$1" \
    | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" PATH="$2" TALOS_TEST_SHIM_GIT="$SB/gitstubbin/git" "$REALPY" "$KIT/hooks/pre-tool-guard.py" 2>&1 >/dev/null; echo "rc=$?"
}
for c in "git add memory wiki .learnings && git commit -m weekly" "git status" "bash -c 'git commit -m x'" "if true; then git add memory; fi" "timeout 5 git add memory"; do
  out="$(gitguard "$c" "$SB/gitstubbin:$ORIGPATH")"
  { <<<"$out" grep -q "git isn't installed on this Mac: it has no Apple developer tools" && <<<"$out" grep -q 'rc=2'; } && ok "pre-tool-guard refuses a git that is the stub, in plain words: $c" || no "pre-tool-guard on the stub git: $c" "$out"
done
darwin_hook() { # darwin_hook <command> <PATH> -> rc and the words
  "$REALPY" -c 'import json,sys; print(json.dumps({"tool_name":"Bash","tool_input":{"command":sys.argv[1]},"cwd":"/tmp"}))' "$1" \
    | env -u TALOS_TEST_SHIM_GIT -u TALOS_TEST_SHIM_PYTHON CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" PATH="$2" TALOS_PYTHON="" "$REALPY" -c 'import runpy,sys; sys.platform="darwin"; runpy.run_path(sys.argv[1], run_name="__main__")' "$KIT/hooks/pre-tool-guard.py" 2>&1 >/dev/null; echo "rc=$?"
}
if [ -x /usr/bin/git ]; then
  XSOK="$SB/xsok"; mkdir -p "$XSOK"; printf '#!/bin/sh\nexit 0\n' > "$XSOK/xcode-select"; chmod +x "$XSOK/xcode-select"
  out="$(darwin_hook "git status" "$XSOK:/usr/bin:/bin")"
  <<<"$out" grep -q 'rc=0' && ok "pre-tool-guard: with Xcode (xcode-select -p succeeds) the real /usr/bin/git is let through" || no "pre-tool-guard refused the real git on a Mac with the tools" "$out"
  XSNO="$SB/xsno"; mkdir -p "$XSNO"; printf '#!/bin/sh\nexit 2\n' > "$XSNO/xcode-select"; chmod +x "$XSNO/xcode-select"
  out="$(darwin_hook "git status" "$XSNO:/usr/bin:/bin")"
  { <<<"$out" grep -q 'rc=2' && <<<"$out" grep -q "git isn't installed on this Mac"; } && ok "pre-tool-guard: without the tools (xcode-select -p fails) /usr/bin/git is the stub and is refused" || no "pre-tool-guard on the stub /usr/bin/git" "$out"
  XSBROKEN="$SB/xsbroken"; mkdir -p "$XSBROKEN"; printf '#!/bin/sh\nexit 0\n' > "$XSBROKEN/xcode-select"; chmod 644 "$XSBROKEN/xcode-select"
  out="$(darwin_hook "git status" "$XSBROKEN:/usr/bin:/bin")"
  <<<"$out" grep -q 'rc=0' && ok "pre-tool-guard: an xcode-select that cannot run fails open (git is not taken away)" || no "pre-tool-guard failed closed on a broken xcode-select" "$out"
else echo "  skip   no /usr/bin/git on this machine for the Mac-with-Xcode check"; fi
# the restricted job rules: no .. anywhere, and the launcher only with a script to run
for bad in 'Bash(bash {{TALOS_HOME}}/scripts/../x.sh)' 'Bash(bash {{TALOS_HOME}}/scripts/talos-py.sh)' 'Bash(bash {{TALOS_HOME}}/scripts/talos-py.sh {{TALOS_HOME}}/scripts/../../x.py)'; do
  rm -rf "$SB/badjobs"; mkdir -p "$SB/badjobs"; cp -R "$KIT/jobs" "$SB/badjobs/jobs"; mkdir -p "$SB/badjobs/scripts"
  BAD="$bad" "$REALPY" - "$SB/badjobs/jobs/jobs.json" <<'PY'
import json, os, sys
p = sys.argv[1]; d = json.load(open(p))
for j in d:
    if j["id"] == "talos-state-sweep":
        j["allowed_tools"].append(os.environ["BAD"])
json.dump(d, open(p, "w"))
PY
  "$REALPY" "$KIT/scripts/talos-jobs.py" validate --kit-dir "$SB/badjobs" >/dev/null 2>&1 && no "the job rule check accepted: $bad" || ok "talos-jobs validate refuses: $bad"
done
# ---- 6. the kit installer, from a source with no .git and a .talos-commit
SRCT="$SB/tarball"; mkdir -p "$SRCT"; cp -R "$KIT" "$SRCT/kit"; printf '%s\n' "$SHA" > "$SRCT/.talos-commit"
rm -rf "$SRCT/kit/.git"
mkdir -p "$SB/ih" "$SB/ih2"
out="$(HOME="$SB/ih" TALOS_PYTHON="$FAKE/app-python3" bash "$SRCT/kit/install.sh" --agent-dir "$SB/ih/agent" --no-chronos 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && ! stub_ran && [ -e "$USED" ]; } && ok "kit install.sh: runs on the fake Mac through TALOS_PYTHON and never runs the stubs" || no "kit install.sh (rc=$rc, stub ran: $(stub_ran && echo yes || echo no))" "$(printf '%s' "$out" | tail -5)"
<<<"$out" grep -q "commit ${SHA:0:7}" && ok "kit install.sh: the source commit is read from .talos-commit" || no "kit install.sh commit stamp" "$(<<<"$out" grep 'kit version')"
clean
out="$(HOME="$SB/ih2" bash "$SRCT/kit/install.sh" --agent-dir "$SB/ih2/agent" --no-chronos 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'Talos app' && ! stub_ran; } && ok "kit install.sh: with no python at all it stops and says to open the Talos app, without running the stub" || no "kit install.sh with no python (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
clean

echo "  noclt: PASS $PASS FAIL $FAIL"
[ "$FAIL" = 0 ]
