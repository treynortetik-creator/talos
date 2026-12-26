#!/usr/bin/env bash
# test-noclt.sh -- a Mac with NO Apple command line tools (G2). There /usr/bin/python3 and /usr/bin/git are stubs that open an install
# dialog when RUN, so nothing in setup or at runtime may run them. The fake machine lives in a temp folder put at the FRONT of this
# test's PATH only (never in ~/.local/bin or anywhere on the real PATH): a `uname` that says Darwin, an `xcode-select` that fails, and a
# python3 and git (the "stubs", named to the code by TALOS_TEST_SHIM_PYTHON and TALOS_TEST_SHIM_GIT, which only tests set) that leave a
# mark when run. The real python3 is reached only through TALOS_PYTHON, a wrapper that leaves its own mark. Every check asserts the
# stub mark is absent, and where it matters that the wrapper's mark is there.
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
# a version manager's shim (pyenv) puts its own bin first on PATH when it runs, which would hide the PATH each check sets: use the
# interpreter itself (#424)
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
mkdir -p "$SB/agent-bin" "$SB/brew"; cp "$KIT/../apps/desktop/Resources/python-agent/git" "$SB/agent-bin/git" 2>/dev/null || printf '#!/bin/sh\nexit 127\n' > "$SB/agent-bin/git"
printf '#!/bin/sh\nexit 0\n' > "$SB/brew/git"; chmod +x "$SB/agent-bin/git" "$SB/brew/git"
for d in scripts hooks; do
  { [ "$(PATH="$SB/agent-bin:$FAKE" "$REALPY" -c 'import sys; sys.path.insert(0, sys.argv[1]); import _talos_git as g; print(g.real_git())' "$KIT/$d")" = None ] \
    && [ "$(PATH="$SB/agent-bin:$SB/brew" "$REALPY" -c 'import sys; sys.path.insert(0, sys.argv[1]); import _talos_git as g; print(g.real_git())' "$KIT/$d")" = "$SB/brew/git" ]; } \
    && ok "helper: $d/_talos_git.py passes over the app's stand-in for git" || no "$d/_talos_git.py took the stand-in"
done
( . "$KIT/scripts/_talos_py.sh"; PATH="$SB/agent-bin:$PATH"; talos_use_git; [ -z "$TALOS_GITBIN" ] && [ "$(PATH="$SB/agent-bin:$SB/brew:$PATH" talos_path_git)" = "$SB/brew/git" ] ) && ok "helper: _talos_py.sh passes over it too" || no "_talos_py.sh took the stand-in"
stub_ran && no "helper ran the stub" "$(cat "$MARK")" || ok "helper: the stub never ran"
( export PATH="$ORIGPATH"; . "$KIT/scripts/_talos_py.sh"; [ -n "$(talos_py)" ] ) && ok "helper: on a machine where the PATH python3 is real it is used" || no "helper refused a real python3"
SHA=0123456789abcdef0123456789abcdef01234567
mkdir -p "$SB/src/kit"; printf '%s\n' "$SHA" > "$SB/src/.talos-commit"
[ "$( . "$KIT/scripts/_talos_py.sh"; talos_source_commit "$SB/src/kit")" = "$SHA" ] && ok "helper: the commit comes from .talos-commit at the source root" || no "no commit from .talos-commit"
rm "$SB/src/.talos-commit"; printf '{"v":1,"tag":"v1.0.0","version":"1.0.0","gitSha":"%s"}\n' "$SHA" > "$SB/src/.talos-source.json"
[ "$( . "$KIT/scripts/_talos_py.sh"; talos_source_short "$SB/src/kit")" = "${SHA:0:7}" ] && ok "helper: ... or from .talos-source.json" || no "no commit from .talos-source.json"

# ---- 2. the launcher a restricted job runs
clean; printf 'print("hi")\n' > "$SB/hi.py"
out="$(bash "$KIT/scripts/talos-py.sh" "$SB/hi.py" 2>&1)"; rc=$?
{ [ "$rc" = 127 ] && ! stub_ran; } && ok "talos-py.sh: no python means exit 127 and one line, and the stub never ran" || no "talos-py.sh with no python (rc=$rc)" "$out"
out="$(TALOS_PYTHON="$FAKE/app-python3" bash "$KIT/scripts/talos-py.sh" "$SB/hi.py" 2>&1)"
{ [ "$out" = hi ] && [ -e "$USED" ] && ! stub_ran; } && ok "talos-py.sh: runs the script with TALOS_PYTHON" || no "talos-py.sh with TALOS_PYTHON" "$out"

# ---- 2b. uv: it looks for git, python3, install_name_tool and cc itself. Without the tools it meets the stand-ins; with them, the real ones
clean; mkdir -p "$SB/uvbin" "$SB/tools"; printf '#!/bin/sh\necho "uv $* ${UV_PYTHON_PREFERENCE:-}"\nfor t in git python3 install_name_tool cc; do "$t" -x; done\nexit 7\n' > "$SB/uvbin/uv"
for t in install_name_tool cc; do cp "$FAKE/git" "$FAKE/$t"; done; printf '#!/bin/sh\nexit 0\n' > "$SB/tools/xcode-select"; chmod +x "$SB/uvbin/uv" "$SB/tools/xcode-select"
out="$(PATH="$FAKE:$SB/uvbin:$ORIGPATH" env -u UV_PYTHON_PREFERENCE -u UV_MANAGED_PYTHON -u UV_NO_MANAGED_PYTHON bash "$KIT/scripts/uv.sh" uv venv "a b" 2>&1)"; rc=$?
{ [ "$rc" = 7 ] && [ "$out" = "uv venv a b only-managed" ] && ! stub_ran; } && ok "uv.sh: with no tools uv runs as asked and no stub runs" || no "uv.sh with no tools (rc=$rc)" "$out $(cat "$MARK" 2>/dev/null)"
PATH="$SB/tools:$FAKE:$SB/uvbin:$ORIGPATH" bash "$KIT/scripts/uv.sh" uv venv >/dev/null 2>&1
[ "$(wc -l < "$MARK" 2>/dev/null | tr -d ' ')" = 4 ] && ok "uv.sh: on a Mac with the tools uv finds the real ones" || no "uv.sh hid the real tools" "$(cat "$MARK" 2>/dev/null)"
rm -f "$FAKE/install_name_tool" "$FAKE/cc"; clean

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
# with TALOS_PYTHON the script runs
rm -f "$SB/hook-ran"; cmd="$("$REALPY" -c 'import json,sys; d=json.load(open(sys.argv[1])); print([h["command"] for g in d["hooks"]["Stop"] for h in g["hooks"] if "hands-free" in h["command"]][0])' "$KIT/templates/dot-claude/settings.json")"
CLAUDE_PROJECT_DIR="$A" TALOS_PYTHON="$FAKE/app-python3" sh -c "$cmd" </dev/null >/dev/null 2>&1
{ grep -q 'hands-free.py ran' "$SB/hook-ran" 2>/dev/null && [ -e "$USED" ] && ! stub_ran; } && ok "hooks: with TALOS_PYTHON the script runs, through it" || no "hook with TALOS_PYTHON did not run through it"
clean
# the session-start fallback tells the owner to open the app
cmd="$("$REALPY" -c 'import json,sys; d=json.load(open(sys.argv[1])); print([h["command"] for g in d["hooks"]["SessionStart"] for h in g["hooks"] if "session-start" in h["command"]][0])' "$KIT/templates/dot-claude/settings.json")"
out="$(CLAUDE_PROJECT_DIR="$A" sh -c "$cmd" </dev/null 2>&1)"
{ <<<"$out" grep -q 'Talos app' && ! <<<"$out" grep -q 'xcode-select'; } && ok "hooks: the session-start fallback says to open the Talos app, not xcode-select" || no "session-start fallback text" "$out"
# the app's python3 in the agent's Bash commands: the shipped session-start command writes CLAUDE_ENV_FILE, then a shell runs the way
# Claude Code's Bash tool does, its snapshot (with /usr/bin in front) and then that file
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
# the Chronos session hook command the jobs tool writes
cmd="$(TALOS_JOBS="$KIT/scripts/talos-jobs.py" "$REALPY" -c 'import importlib.util,os; s=importlib.util.spec_from_file_location("tj", os.environ["TALOS_JOBS"]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.hook_command("/x/hooks/chronos-session-start.py"))')"
sh -c "$cmd" </dev/null >/dev/null 2>&1; rc=$?
{ [ "$rc" = 0 ] && ! stub_ran; } && ok "chronos hook command: fails open and runs no stub" || no "chronos hook command rc=$rc" "$cmd"
clean

# ---- 4. an existing folder's old kit commands move to the new ones (settings-merge), byte for byte; the owner's own are left alone
OLDS="$SB/old-settings"; mkdir -p "$OLDS/.claude" "$OLDS/hooks" "$OLDS/templates/dot-claude"
cp "$KIT/templates/dot-claude/settings.json" "$OLDS/templates/dot-claude/settings.json"
for s in $(ls "$A/hooks"); do cp "$A/hooks/$s" "$OLDS/hooks/$s"; done
cp "$KIT/hooks/statusline.py" "$OLDS/hooks/statusline.py"
"$REALPY" - "$KIT" "$OLDS/.claude/settings.json" <<'PY'
import importlib.util, json, os, re, sys
kit, out = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location("sm", os.path.join(kit, "scripts", "settings-merge.py"))
sm = importlib.util.module_from_spec(spec); spec.loader.exec_module(sm)
olds = json.load(open(os.path.join(kit, "scripts", "_settings_old_commands.json")))
live = json.load(open(os.path.join(kit, "templates", "dot-claude", "settings.json")))
n = 0
for gs in live["hooks"].values():
    for g in gs:
        for h in g["hooks"]:
            c = h.get("command", "")
            if "TALOS_PYTHON" not in c:
                continue
            script = re.search(r"hooks/([A-Za-z0-9_.-]+\.py)", c).group(1)
            cands = [o for o in olds["hooks"] if 'hooks/%s"' % script in o and sm.role(o) == sm.role(c)]
            assert len(cands) == 1, (script, cands)
            h["command"] = cands[0]; n += 1
live["statusLine"]["command"] = olds["statusLine"][0]
# the owner's own: an interpreter of his choice with flags, and a shipped string with one thing added
stop = live["hooks"]["Stop"][0]["hooks"][0]
stop["command"] = 'f="$CLAUDE_PROJECT_DIR/hooks/channel-debt.py"; [ -f "$f" ] || exit 0; timeout 5 /opt/homebrew/bin/python3 -X dev "$f"'
ar = [h for g in live["hooks"]["PreToolUse"] for h in g["hooks"] if "action-rules.py" in h["command"]][0]
ar["command"] += " # mine"
json.dump(live, open(out, "w"), indent=2)
print(n)
PY
out="$("$REALPY" "$KIT/scripts/settings-merge.py" --agent-dir "$OLDS" 2>&1)"
{ <<<"$out" grep -q 'would update' && <<<"$out" grep -q 'statusline.py on statusLine'; } && ok "settings-merge: a dry run says which old commands, the statusLine among them, it would update" || no "settings-merge dry run says nothing about updates" "$out"
out="$("$REALPY" "$KIT/scripts/settings-merge.py" --agent-dir "$OLDS" --apply 2>&1)"
"$REALPY" - "$KIT/templates/dot-claude/settings.json" "$OLDS/.claude/settings.json" <<'PY' && ok "settings-merge: every old shipped command (session-start and the statusLine too) is now the template's; the owner's two edits are untouched" || no "settings-merge migration" "$out"
import json, sys
t, l = (json.load(open(p)) for p in sys.argv[1:3])
tc = {(ev, i, j): h["command"] for ev, gs in t["hooks"].items() for i, g in enumerate(gs) for j, h in enumerate(g["hooks"])}
bad = []
for (ev, i, j), want in tc.items():
    got = l["hooks"][ev][i]["hooks"][j]["command"]
    if "channel-debt" in want and ev == "Stop":
        assert "timeout 5 /opt/homebrew/bin/python3 -X dev" in got, got
    elif "action-rules.py" in want:
        assert got.endswith(" # mine") and "command -v python3" in got, got
    elif got != want:
        bad.append((ev, want[:60]))
assert not bad, bad
assert l["statusLine"]["command"] == t["statusLine"]["command"]
PY
out="$("$REALPY" "$KIT/scripts/settings-merge.py" --agent-dir "$OLDS" 2>&1)"
<<<"$out" grep -q 'would update' && no "settings-merge is not idempotent" "$out" || ok "settings-merge: a second run updates nothing"

# ---- 4b. the stub is the stub by file, not only by its spelling; no xcode-select on a Mac means no tools; a directory is no python
clean
mkdir -p "$SB/linkbin"; ln -s "$FAKE/python3" "$SB/linkbin/python3"; cp "$FAKE/uname" "$FAKE/xcode-select" "$SB/linkbin/"   # a link to the stub, on a fake Mac with no tools
( . "$KIT/scripts/_talos_py.sh"; PATH="$SB/linkbin:$ORIGPATH"; ! talos_py >/dev/null ) && ok "helper: a link to the stub python is the stub" || no "helper took a link to the stub"
( . "$KIT/scripts/_talos_py.sh"; talos_is_shim "$FAKE//python3" ) && ok "helper: /usr/bin//python3-style spellings of the stub are the stub" || no "helper missed a doubled slash"
NOXS="$SB/noxs"; mkdir -p "$NOXS"; cp "$FAKE/uname" "$NOXS/"; ln -s "$FAKE/python3" "$NOXS/python3"; ln -s "$FAKE/git" "$NOXS/git"   # a fake Mac with no xcode-select at all
( . "$KIT/scripts/_talos_py.sh"; PATH="$NOXS"; ! talos_py >/dev/null && ! talos_git "$KIT/.." >/dev/null ) && ok "helper: Darwin with no xcode-select on PATH counts as no tools" || no "helper took the stub with no xcode-select"
cmd="$("$REALPY" -c 'import json,sys; d=json.load(open(sys.argv[1])); print([h["command"] for g in d["hooks"]["Stop"] for h in g["hooks"] if "hands-free" in h["command"]][0])' "$KIT/templates/dot-claude/settings.json")"
for P in "$SB/linkbin:$ORIGPATH" "$NOXS"; do   # the no-xcode-select case has a PATH of its own: a Mac has the real one in /usr/bin
  CLAUDE_PROJECT_DIR="$A" PATH="$P" /bin/sh -c "$cmd" </dev/null >/dev/null 2>&1; rc=$?
  { [ "$rc" = 0 ] && ! stub_ran; } && ok "hooks: with the stub reachable only as ${P%%:*}, the hook runs no stub and fails open" || no "hook on PATH ${P%%:*}: rc=$rc"
  clean
done
CLAUDE_PROJECT_DIR="$A" TALOS_PYTHON="$FAKE" sh -c "$cmd" </dev/null >/dev/null 2>&1; rc=$?
{ [ "$rc" = 0 ] && ! stub_ran; } && ok "hooks: a TALOS_PYTHON that is a folder is no python" || no "hook with a folder as TALOS_PYTHON: rc=$rc"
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
# pip, ensurepip and `python -m pip` never run against the app's python (a .pth file in its tree would run in every guard)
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
# R1-1: the shell around the command must not hide it (keywords, wrapper arguments, sh -c, $TALOS_PYTHON, quoted module names, -c strings)
while IFS= read -r c; do
  [ -n "$c" ] || continue
  [ "$(guard_rc "$c" "$APPH/python/bin:$SB/sysbin:$ORIGPATH" "$APPPY")" = 2 ] && ok "pre-tool-guard refuses (app python first): $c" || no "pre-tool-guard let through, hidden: $c"
done <<'LIST'
if true; then python3 -m pip install x; fi
while true; do python3 -m pip install x; done
for i in 1 2; do python3 -m pip install x; done
until false; do python3 -m ensurepip; done
{ python3 -m pip install x; }
bash -c "python3 -m pip install x"
sh -c 'python3 -m pip install x'
zsh -c "pip3 install x"
bash -lc "cd /tmp && python3 -m pip install x"
timeout 5 python3 -m pip install x
timeout -k 2 5 python3 -m pip install x
nice -n 5 python3 -m pip install x
time -p python3 -m pip install x
env -i python3 -m pip install x
env -i FOO=1 python3 -m pip install x
env -u HOME python3 -m pip install x
! python3 -m pip install x
sudo -u nobody python3 -m pip install x
python3 -m "pip" install x
python3 -m 'ensurepip'
python3 -m pip.__main__ install x
python3 -m pip._internal.cli.main install x
python3 -c "import pip; pip.main(['install', 'x'])"
python3 -c 'from pip._internal.cli.main import main; main()'
python3 -X dev -W ignore -m pip install x
LIST
while IFS= read -r c; do
  [ -n "$c" ] || continue
  [ "$(guard_rc "$c" "$SB/sysbin:$ORIGPATH" "")" = 2 ] && ok "pre-tool-guard refuses \$TALOS_PYTHON even with none set: $c" || no "pre-tool-guard let through: $c"
done <<'LIST'
$TALOS_PYTHON -m pip install x
"$TALOS_PYTHON" -m pip install x
${TALOS_PYTHON} -m pip install x
bash -c '$TALOS_PYTHON -m ensurepip'
LIST
while IFS= read -r c; do
  [ -n "$c" ] || continue
  [ "$(guard_rc "$c" "$APPH/python/bin:$SB/sysbin:$ORIGPATH" "$APPPY")" = 0 ] && ok "pre-tool-guard allows the harmless: $c" || no "pre-tool-guard refused: $c"
done <<'LIST'
timeout 5 python3 script.py
bash -c "python3 script.py"
if true; then python3 -c 'print(1)'; fi
env -i python3 -m venv .venv
bash -c "echo pip"
python3 -c "print('pip')"
nice -n 5 python3 -m venv .venv
time -p ls
LIST
# R1-7: with no real git the agent is not told to commit weekly, and a git that is the stub is refused with one plain line
for t in rules-ledger.md.tmpl; do
  tr '\n' ' ' < "$KIT/templates/$t" | grep -qi 'R-31.*only where git is really installed' && ok "$t: the weekly R-31 commit is conditional on a real git" || no "$t: R-31 does not say the commit needs a real git"
done
mkdir -p "$SB/gitstubbin"; printf '#!/bin/sh\necho "$0 $*" >> "%s"\nexit 1\n' "$MARK" > "$SB/gitstubbin/git"; chmod +x "$SB/gitstubbin/git"
cp "$FAKE/uname" "$FAKE/xcode-select" "$SB/gitstubbin/"
gitguard() { # gitguard <command> <PATH> -> the guard's exit code and its words
  "$REALPY" -c 'import json,sys; print(json.dumps({"tool_name":"Bash","tool_input":{"command":sys.argv[1]},"cwd":"/tmp"}))' "$1" \
    | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" PATH="$2" TALOS_TEST_SHIM_GIT="$SB/gitstubbin/git" "$REALPY" "$KIT/hooks/pre-tool-guard.py" 2>&1 >/dev/null; echo "rc=$?"
}
for c in "git add memory wiki .learnings && git commit -m weekly" "git status" "bash -c 'git commit -m x'" "if true; then git add memory; fi" "timeout 5 git add memory"; do
  out="$(gitguard "$c" "$SB/gitstubbin:$ORIGPATH")"
  { <<<"$out" grep -q "git isn't installed on this Mac; Talos skips the weekly commit until it is." && <<<"$out" grep -q 'rc=2'; } && ok "pre-tool-guard refuses a git that is the stub, in plain words: $c" || no "pre-tool-guard on the stub git: $c" "$out"
done
out="$(gitguard "git status" "$SB/agent-bin:$SB/gitstubbin:$ORIGPATH")"; <<<"$out" grep -q 'rc=2' && ok "pre-tool-guard: the app's stand-in in front does not hide the stub" || no "pre-tool-guard with the stand-in" "$out"
# a real git, and a command that only mentions git, are not refused
RG2="$(PATH="$ORIGPATH" command -v git || true)"
if [ -n "$RG2" ]; then mkdir -p "$SB/realgit2"; ln -sf "$RG2" "$SB/realgit2/git"
  out="$(gitguard "git status" "$SB/realgit2:$ORIGPATH")"; <<<"$out" grep -q 'rc=0' && ok "pre-tool-guard lets a real git through" || no "pre-tool-guard refused a real git" "$out"; fi
out="$(gitguard "echo git" "$SB/gitstubbin:$ORIGPATH")"; <<<"$out" grep -q 'rc=0' && ok "pre-tool-guard: a command that only says git is not refused" || no "pre-tool-guard refused echo git" "$out"

# R2-1: on a Mac WITH the tools the hook must let the real /usr/bin/git through (no test stub named): the platform is forced to darwin, a fake
# xcode-select answers, and /usr/bin/git is the file the stub check compares with (this test's own stub variables are taken off). A broken check must fail OPEN, never take git away.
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

# R2-2: a quote that a ; or | inside it cut in two must never crash the hook (unattended, a crash blocks an ordinary command)
ug_rc() { "$REALPY" -c 'import json,sys; print(json.dumps({"tool_name":"Bash","tool_input":{"command":sys.argv[1]},"cwd":"/tmp"}))' "$1" \
    | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" TALOS_UNATTENDED=1 PATH="$SB/sysbin:$ORIGPATH" TALOS_PYTHON="" "$REALPY" "$KIT/hooks/pre-tool-guard.py" >/dev/null 2>&1; echo $?; }
while IFS= read -r c; do
  [ -n "$c" ] || continue
  [ "$(ug_rc "$c")" = 0 ] && ok "pre-tool-guard, unattended, lets through: $c" || no "pre-tool-guard blocked or crashed on: $c"
done <<'LIST'
awk '{print $1 "|" $2}' f
jq -r '.[] | "\(.a)"'
sed 's/"//g; s/x/y/'
git commit -m 'fix "a; b" thing'
LIST

# R2-3: the early "pip named with the tree" refusal says why, in words (it said "it True")
out="$("$REALPY" -c 'import json,sys; print(json.dumps({"tool_name":"Bash","tool_input":{"command":sys.argv[1]},"cwd":"/tmp"}))' "pip install --target $APPH/python/lib x" \
  | CLAUDE_PROJECT_DIR=/tmp TALOS_APP_HOME="$APPH" PATH="$SB/sysbin:$ORIGPATH" TALOS_PYTHON="" "$REALPY" "$KIT/hooks/pre-tool-guard.py" 2>&1 >/dev/null)"
{ <<<"$out" grep -q "would install with pip into the Talos app's own python" && ! <<<"$out" grep -q "it True"; } && ok "pre-tool-guard: pip --target into the tree is refused with the reason, not 'it True'" || no "pip --target message" "$out"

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
clean

# the commit stamp is read as strictly as the bridge reads it: one 40-hex id, a regular file of at most 64 bytes, nothing joined across lines
CS="$SB/cs/kit"; mkdir -p "$CS"; csbad=0
for content in "${SHA}${SHA}" "$(printf '%s\n%s' "${SHA:0:20}" "${SHA:20}")" "$(printf '%s\n%s\n' "$SHA" "$SHA")" "${SHA:0:39}" "${SHA}0" "$(printf '%s' "$SHA" | tr a-f A-F)" "$(printf '%65s' | tr ' ' a)"; do
  printf '%s\n' "$content" > "$SB/cs/.talos-commit"
  [ -z "$( . "$KIT/scripts/_talos_py.sh"; talos_source_commit "$CS")" ] || { csbad=1; no "shell talos_source_commit took: $content"; }
  [ -z "$("$REALPY" -c 'import sys; sys.path.insert(0, sys.argv[1]); import _talos_git; print(_talos_git.source_commit(sys.argv[2]))' "$KIT/scripts" "$CS")" ] || { csbad=1; no "python source_commit took: $content"; }
done
printf '%s\n' "$SHA" > "$SB/cs/.talos-commit"
[ "$( . "$KIT/scripts/_talos_py.sh"; talos_source_commit "$CS")" = "$SHA" ] && [ "$("$REALPY" -c 'import sys; sys.path.insert(0, sys.argv[1]); import _talos_git; print(_talos_git.source_commit(sys.argv[2]))' "$KIT/scripts" "$CS")" = "$SHA" ] && [ "$csbad" = 0 ] && ok "commit stamp: one clean id is read, every malformed or joined one is refused (shell and python)" || no "commit stamp strictness"
# a time limit that stops the whole process group (a bare `timeout` is not on macOS): an inline perl group limiter (a kit test never
# reads the repository's scripts/, so a change there does not have to run the kit lane)
LIMIT=(perl -e '$t=shift; $p=fork; if(!$p){setpgrp(0,0); exec @ARGV} $SIG{ALRM}=sub{kill "TERM",-$p; exit 142}; alarm $t; waitpid($p,0); exit($? & 127 ? 128+($? & 127) : $? >> 8)')
# the statusLine walk-up ends at . and / (a relative CLAUDE_PROJECT_DIR used to loop forever)
sl="$("$REALPY" -c 'import json,sys; print(json.load(open(sys.argv[1]))["statusLine"]["command"])' "$KIT/templates/dot-claude/settings.json")"
mkdir -p "$SB/nosl"; ( cd "$SB/nosl" && CLAUDE_PROJECT_DIR=. PATH="$PATH" "${LIMIT[@]}" 10 sh -c "$sl" </dev/null >/dev/null 2>&1 ); rc=$?
[ "$rc" = 0 ] && ok "statusLine: a relative CLAUDE_PROJECT_DIR with no hooks/statusline.py ends (it looped forever)" || no "statusLine walk-up did not end (rc=$rc)"
# job rule spellings: ./ and // are no way round the launcher pattern
for bad in 'Bash(bash {{TALOS_HOME}}/scripts/./talos-py.sh -mpip)' 'Bash(bash {{TALOS_HOME}}/scripts//talos-py.sh -mpip)' 'Bash(bash {{TALOS_HOME}}/scripts/talos-py.sh {{TALOS_HOME}}/scripts//x.py)' 'Bash(bash {{TALOS_HOME}}/scripts/talos-py.sh -mpip)' 'Bash(bash {{TALOS_HOME}}/scripts/TALOS-PY.SH -mpip)' 'Bash(bash {{TALOS_HOME}}/scripts/Talos-Py.sh -mpip)'; do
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

# ---- 5. weekly snapshot: the first commit is made lazily, only when real git exists
clean
SN="$SB/snap"; mkdir -p "$SN/scripts" "$SN/memory"; cp "$KIT/scripts/weekly-snapshot.sh" "$KIT/scripts/_talos_py.sh" "$KIT/scripts/_agent_root.py" "$SN/scripts/" 2>/dev/null
echo x > "$SN/memory/a.md"; echo "version: 1" > "$SN/.talos-version"; echo "# agent" > "$SN/CLAUDE.md"; mkdir -p "$SN/.claude"; echo "{}" > "$SN/.claude/settings.json"
out="$( cd "$SN" && bash scripts/weekly-snapshot.sh 2>&1 )"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'no git on this computer' && [ ! -e "$SN/.git" ] && ! stub_ran; } && ok "snapshot: with no real git it says so, makes nothing and runs no stub" || no "snapshot without git (rc=$rc)" "$out"
RG="$(PATH="$ORIGPATH" command -v git || true)"
# on a Mac without Apple's tools the git found is their stub, not a real git (asked of this Mac, with the test's own stand-ins off)
NO_RG="no real git on this machine"
if [ -n "$RG" ] && ( unset DEVELOPER_DIR TALOS_TEST_SHIM_GIT TALOS_TEST_SHIM_PYTHON; PATH="$ORIGPATH"; . "$KIT/scripts/_talos_py.sh"; talos_is_shim "$RG" ); then
  RG=""; NO_RG="the git found is Apple's stub and the developer tools are not installed"
fi
if [ -n "$RG" ]; then
  mkdir -p "$SB/realgit"; ln -s "$RG" "$SB/realgit/git"
  out="$( cd "$SN" && PATH="$SB/realgit:$FAKE:$ORIGPATH" bash scripts/weekly-snapshot.sh 2>&1 )"; rc=$?
  { [ "$rc" = 0 ] && [ -d "$SN/.git" ] && <<<"$out" grep -q 'committed' && ! stub_ran && "$RG" -C "$SN" ls-files | grep -q '^CLAUDE.md$' && "$RG" -C "$SN" ls-files | grep -q '^.claude/settings.json$'; } && ok "snapshot: with a real git the first repository and commit are made then, holding what day zero would have (CLAUDE.md, .claude)" || no "lazy first commit (rc=$rc)" "$out"
else echo "  skip   $NO_RG: the lazy first commit is not tried"; fi
clean

# ---- 5b. session start asks git only when it is real: a folder with a .git and a dirty memory/ must not run the stub
clean; SS="$SB/ss"; mkdir -p "$SS/.git" "$SS/memory" "$SS/wiki"; echo x > "$SS/memory/a.md"
( cd "$SS" && printf '{"source":"startup","session_id":"s1"}' | CLAUDE_PROJECT_DIR="$SS" "$REALPY" "$KIT/hooks/session-start.py" >/dev/null 2>&1 )
! stub_ran && ok "session-start: with a .git and no real git it runs no git (the stub never ran)" || no "session-start ran the stub git" "$(cat "$MARK")"
clean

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
