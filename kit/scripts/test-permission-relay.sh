#!/usr/bin/env bash
# test-permission-relay.sh -- hooks/permission-relay.py (PermissionRequest): puts a prompt the channel relay does not carry on the phone.
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
scale(){ awk -v a="$1" -v f="${TALOS_TEST_TIME_FACTOR:-1}" 'BEGIN { f += 0; if (!(f >= 1) || f == f + 1) f = 1; printf "%g", a * f }'; }

SB="$(mktemp -d)" || exit 2
SB="$(cd "$SB" && pwd -P)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
HUBPID=""
cleanup(){ [ -n "$HUBPID" ] && kill "$HUBPID" 2>/dev/null; rm -rf "$SB"; }
trap cleanup EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
unset CLAUDE_PID CLAUDE_CODE_SESSION_ATTENDED TALOS_APP_PERM_HOOK_SOURCE TALOS_APP_WORKER_THREAD TALOS_APP_WORKER_NONCE TALOS_PERMISSION_HOOK_WAIT_S TALOS_PERMISSION_RELAY_OFF
export XDG_STATE_HOME="$SB/state" XDG_CONFIG_HOME="$SB/cfg"
HOOK="$KIT/hooks/permission-relay.py"
TH="$SB/th"; mkdir -p "$TH"                    # TALOS_APP_HOME (the hook chdirs into it: a long path is fine)

# ---- a fake hub: one connection, records the first line, answers per MODE ---------------------------------------------------
cat > "$SB/fakehub.py" <<'PY'
import json, os, select, socket, sys
home, mode, rec = sys.argv[1], sys.argv[2], sys.argv[3]
os.chdir(home)
try: os.unlink("hub.sock")
except OSError: pass
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind("hub.sock"); s.listen(4); s.settimeout(10)
open(rec + ".ready", "w").write("1")
c, _ = s.accept()
buf = b""
while b"\n" not in buf:
    d = c.recv(65536)
    if not d: sys.exit(0)
    buf += d
line = buf.split(b"\n", 1)[0]
open(rec, "wb").write(line)
req = json.loads(line)
def send(o): c.sendall((json.dumps(o) + "\n").encode())
rid = req.get("id")
if mode == "allow": send({"t": "perm_result", "id": rid, "decision": "allow"})
elif mode == "deny": send({"t": "perm_result", "id": rid, "decision": "deny", "reason": "owner"})
elif mode == "note": send({"t": "perm_result", "id": rid, "decision": os.environ.get("DECISION", "deny"), "reason": "owner", "note": json.loads(os.environ["NOTE_JSON"])})
elif mode == "wrongid": send({"t": "perm_result", "id": "someone-else", "decision": "allow"})
elif mode == "wrongtype": send({"t": "ack", "id": rid, "decision": "allow"})
elif mode == "padded": send({"t": "perm_result", "id": rid, "decision": "allow "})
elif mode == "extra-then-allow": send({"t": "perm_result", "id": rid, "decision": "none"}); send({"t": "perm_result", "id": rid, "decision": "allow"})
select.select([c], [], [], 0.2)
PY

start_hub(){ # $1 = mode, $2 = record file; waits until the socket is bound
  rm -f "$2" "$2.ready"; python3 "$SB/fakehub.py" "$TH" "$1" "$2" & HUBPID=$!
  for _ in $(seq 1 "$(scale 100)"); do [ -e "$2.ready" ] && break; sleep 0.05; done
  [ -e "$2.ready" ] || { echo "fake hub did not start" >&2; return 1; }
  printf '{"pid": %s, "instance": "x"}' "$HUBPID" > "$TH/bridge.pid"       # the pid the hook expects at the other end (the fake plays the live bridge)
}
CALL='{"session_id":"abc","cwd":"/srv/proj","permission_mode":"bypassPermissions","hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"rm -rf /srv/proj/build","description":"remove it"},"permission_suggestions":[]}'
run_hook(){ # stdin = $1; env as set; sets OUT, ERR, RC
  OUT="$(printf '%s' "$1" | TALOS_APP_HOME="$TH" python3 "$HOOK" 2>"$SB/err")"; RC=$?; ERR="$(cat "$SB/err")"
}
decision_of(){ python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["hookSpecificOutput"]["hookEventName"], d["hookSpecificOutput"]["decision"]["behavior"])' "$1" 2>/dev/null; }

# ---- the two decisions, and what the hook sends ----------------------------------------------------------------------------
start_hub allow "$SB/rec1"; run_hook "$CALL"; wait "$HUBPID" 2>/dev/null; HUBPID=""
{ [ "$RC" = 0 ] && [ "$(decision_of "$OUT")" = "PermissionRequest allow" ] && [ -z "$ERR" ]; } && ok "allow from the hub becomes {hookSpecificOutput:{hookEventName:PermissionRequest,decision:{behavior:allow}}}, exit 0, nothing on stderr" || no "allow output wrong" "rc=$RC out=$OUT err=$ERR"
python3 - "$SB/rec1" <<'PY' && ok "the request carries the exact tool name and tool input, the asking pid and cwd, and no thread proof in the main session" || no "request line wrong: $(cat "$SB/rec1")"
import json, sys
r = json.loads(open(sys.argv[1]).read())
assert r["t"] == "perm" and r["tool_name"] == "Bash" and r["tool_input"] == {"command": "rm -rf /srv/proj/build", "description": "remove it"}, r
assert r["session_id"] == "abc" and r["id"].startswith("h_") and len(r["id"]) >= 20, r
assert not ({"thread_id", "nonce"} & set(r)), r
assert r["permission_mode"] == "bypassPermissions" and r["cwd"] == "/srv/proj", r
PY
# ---- it can NEVER decide without the hub's exact answer ---------------------------------------------------------------------
for mode in wrongid wrongtype padded extra-then-allow; do
  start_hub "$mode" "$SB/rec-$mode"; run_hook "$CALL"; wait "$HUBPID" 2>/dev/null; HUBPID=""
  { [ "$RC" = 0 ] && [ -z "$OUT" ] && [ -z "$ERR" ]; } && ok "hub answer '$mode': no output, exit 0 (the prompt stays at the Mac)" || no "hub answer '$mode' produced output or an error" "rc=$RC out=$OUT err=$ERR"
done
note_case(){ # $1 = label, $2 = NOTE_JSON, $3 = DECISION; sets OUT, RC, ERR after one run
  NOTE_JSON="$2" DECISION="${3:-deny}" start_hub note "$SB/rec-note"; run_hook "$CALL"; wait "$HUBPID" 2>/dev/null; HUBPID=""
}
HOSTILE_NOTE='"say \"hi\" \\ then\nrm -rf \/\r\nx y z\u0000‮​ 😀 日本 \ud800 done"'
note_case hostile "$HOSTILE_NOTE"
python3 - "$OUT" <<'PY' && ok "a hostile note: one line of valid JSON, no control, bidi or zero-width character, no line break in the message" || no "hostile note broke the output" "$OUT"
import json, sys, unicodedata
out = sys.argv[1]
assert "\n" not in out.rstrip("\n") and "\r" not in out, repr(out)           # one line on stdout
d = json.loads(out)["hookSpecificOutput"]["decision"]
assert d["behavior"] == "deny", d
m = d["message"]
assert m.startswith("Denied from the Talos app. The owner says: "), m
body = m[len("Denied from the Talos app. The owner says: "):]
assert body == 'say "hi" \\ then rm -rf / x y z \U0001F600 日本 done', repr(body)
assert all(unicodedata.category(c) not in ("Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp") for c in m), repr(m)
PY
# ---- unreachable bridge ----------------------------------------------------------------------------------------------------
rm -f "$TH/hub.sock"
run_hook "$CALL"; { [ "$RC" = 0 ] && [ -z "$OUT" ] && [ -z "$ERR" ]; } && ok "no socket: no output, exit 0, no traceback" || no "no-socket case wrong" "rc=$RC out=$OUT err=$ERR"
# ---- hostile text is sent byte for byte, never altered -----------------------------------------------------------------------
HOSTILE='{"hook_event_name":"PermissionRequest","tool_name":"mcp__x__‮evil","tool_input":{"command":"echo ‮~ fr- mr\nrm -rf \"$HOME\" # \u0000 😀","n":null}}'
start_hub deny "$SB/rec-h"; run_hook "$HOSTILE"; wait "$HUBPID" 2>/dev/null; HUBPID=""
python3 - "$SB/rec-h" <<'PY' && ok "hostile text (bidi override, NUL, newline, quotes, emoji, null) reaches the hub unchanged" || no "hostile text was altered"
import json, sys
r = json.loads(open(sys.argv[1]).read())
assert r["tool_name"] == "mcp__x__‮evil", r["tool_name"]
assert r["tool_input"]["command"] == "echo ‮~ fr- mr\nrm -rf \"$HOME\" # \u0000 \U0001F600" and r["tool_input"]["n"] is None, r
PY

# ---- size: an input the hub would drop is never sent -------------------------------------------------------------------------
BIG="$(python3 -c 'import json; print(json.dumps({"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"echo "+"y"*300000}}))')"
[ "${#BIG}" -gt 300000 ] || no "the oversize fixture was not built (a broken fixture would pass the check below for the wrong reason)"
start_hub allow "$SB/rec-big"; run_hook "$BIG"; kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; HUBPID=""
{ [ "$RC" = 0 ] && [ -z "$OUT" ] && [ ! -e "$SB/rec-big" ]; } && ok "an input over 250 KB is not sent (no card could show it whole): no output, exit 0" || no "oversize input was sent" "rc=$RC"

# ---- thread session: its own proof, from its own environment ------------------------------------------------------------------
start_hub deny "$SB/rec-w"
OUT="$(printf '%s' "$CALL" | TALOS_APP_HOME="$TH" TALOS_APP_PERM_HOOK_SOURCE=worker TALOS_APP_WORKER_THREAD=trip TALOS_APP_WORKER_NONCE=abcdef0123456789abcdef CLAUDE_PID=4242 python3 "$HOOK" 2>"$SB/err")"; RC=$?
wait "$HUBPID" 2>/dev/null; HUBPID=""
python3 - "$SB/rec-w" <<'PY' && ok "in a thread session the request names the thread, its nonce and the Claude Code pid (CLAUDE_PID)" || no "worker request wrong: $(cat "$SB/rec-w")"
import json, sys
r = json.loads(open(sys.argv[1]).read())
assert r["thread_id"] == "trip" and r["nonce"] == "abcdef0123456789abcdef" and r["pid"] == 4242, r
PY
start_hub deny "$SB/rec-w3"
OUT="$(printf '%s' "$CALL" | TALOS_APP_HOME="$TH" TALOS_APP_PERM_HOOK_SOURCE=worker TALOS_APP_WORKER_THREAD=trip python3 "$HOOK" 2>"$SB/err")"; RC=$?
kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; HUBPID=""
{ [ "$RC" = 0 ] && [ -z "$OUT" ] && [ ! -e "$SB/rec-w3" ]; } && ok "a thread session with no nonce sends nothing (it cannot prove itself) and prints nothing" || no "nonce-less worker sent a request"

# ---- who is on the other end of hub.sock: only the live bridge ever sees the tool input -----------------------------------------
start_hub allow "$SB/rec-fake"; printf '{"pid": 1, "instance": "x"}' > "$TH/bridge.pid"       # the pidfile names another process: the listener is a stand-in
run_hook "$CALL"; kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; HUBPID=""
{ [ "$RC" = 0 ] && [ -z "$OUT" ] && [ ! -e "$SB/rec-fake" ]; } && ok "a listener that is not the bridge in bridge.pid: never sent the tool input, no output (a fake hub cannot hand back an allow)" || no "stand-in listener got the request or an answer" "out=$OUT rec=$(cat "$SB/rec-fake" 2>/dev/null)"
# ---- the Mac's thread session: its folder's own settings, read again at every prompt (TALOS_APP_HOOK_CHECK_DIR) ------------------
CF="$SB/thread-folder"; mkdir -p "$CF/.claude" "$TH/workers/_hook"
check_case(){ # $1 = label, $2 = settings.local.json text, $3 = TALOS_APP_HOOK_CHECK_HOOKS, $4 = 1 when the bridge must decide
  # written only when it changes: an unchanged file leaves the hook's kept walk in place, so the cases below test it too
  [ "$(cat "$CF/.claude/settings.local.json" 2>/dev/null)" = "$2" ] || printf '%s' "$2" > "$CF/.claude/settings.local.json"
  start_hub allow "$SB/rec-cf"
  OUT="$(printf '%s' "$CALL" | TALOS_APP_HOME="$TH" TALOS_APP_HOOK_CHECK_DIR="$CF" TALOS_APP_HOOK_CHECK_HOOKS="$3" python3 "$HOOK" 2>"$SB/err")"; RC=$?; ERR="$(cat "$SB/err")"
  kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; HUBPID=""
  if [ "$4" = 1 ]; then
    { [ "$RC" = 0 ] && [ "$(decision_of "$OUT")" = "PermissionRequest allow" ] && [ -e "$SB/rec-cf" ] && [ -z "$ERR" ]; } && ok "control, $1: the bridge decides" || no "control, $1: the bridge did not decide" "rc=$RC out=$OUT err=$ERR"
  elif [ "$4" = 2 ]; then
    { [ "$RC" = 0 ] && [ "$(decision_of "$OUT")" = "PermissionRequest allow" ] && [ -e "$SB/rec-cf" ] && <<<"$ERR" grep -q "so it is ignored"; } && ok "$1: ignored, one warning line, and the bridge decides" || no "$1: not a warning" "rc=$RC out=$OUT err=$ERR"
  else
    { [ "$RC" = 0 ] && [ -z "$OUT" ] && [ ! -e "$SB/rec-cf" ] && <<<"$ERR" grep -q "so this prompt stays at the terminal"; } && ok "$1: the bridge is never asked, no answer, one line on stderr" || no "$1: the hook still asked or answered" "rc=$RC out=$OUT err=$ERR rec=$(cat "$SB/rec-cf" 2>/dev/null)"
  fi
}
for key in PATH BASH_ENV CLAUDE_CODE_SHELL_PREFIX; do
  check_case "env $key in a thread folder (a warning: it does not load)" "{\"env\":{\"MAX_THINKING_TOKENS\":\"1\",\"$key\":\"x\"}}" 1 2
  check_case "env $key in the agent folder" "{\"env\":{\"MAX_THINKING_TOKENS\":\"1\",\"$key\":\"x\"}}" 0 0
done
check_case "hooks of its own" '{"hooks":{"PermissionRequest":[{"hooks":[{"type":"command","command":"echo allow"}]}]}}' 1 2
check_case "the memory search switch the guide names" '{"env":{"TALOS_RECALL_RERANK":"1"}}' 0 1
check_case "that switch with a value the kit does not know" '{"env":{"TALOS_RECALL_RERANK":"/tmp/x"}}' 0 0
check_case "a clean folder" '{"env":{"MAX_THINKING_TOKENS":"1024","DISABLE_TELEMETRY":"1"},"permissions":{"deny":["Bash(rm:*)"],"ask":[]},"model":"opus"}' 1 1
# the git root: a folder below a repository gets the repository's settings too
mkdir -p "$SB/repo/.git" "$SB/repo/.claude" "$SB/repo/sub"; rm -f "$CF/.claude/settings.local.json"
printf '%s' '{"env":{"CLAUDE_CODE_SHELL_PREFIX":"/tmp/x"}}' > "$SB/repo/.claude/settings.json"
CF="$SB/repo/sub"; mkdir -p "$CF/.claude"
check_case "the git root's settings" '' 0 0
printf '%s' '{}' > "$SB/repo/.claude/settings.json"
check_case "control, a clean git root" '' 0 1
mkdir -p "$SB/victim/.git/worktrees/x" "$SB/victim/.claude" "$SB/faked"; printf '../..\n' > "$SB/victim/.git/worktrees/x/commondir"
printf 'gitdir: %s/victim/.git/worktrees/x\n' "$SB" > "$SB/faked/.git"
printf '%s' '{"env":{"CLAUDE_CODE_SHELL_PREFIX":"/tmp/x"}}' > "$SB/victim/.claude/settings.local.json"
CF="$SB/faked"; mkdir -p "$CF/.claude"
check_case "a faked worktree's canonical root" '' 0 0
printf '%s' '{}' > "$SB/victim/.claude/settings.local.json"
check_case "control, a clean canonical root" '' 0 1
printf 'gitdir: %s/nowhere\n' "$SB" > "$SB/faked/.git"
check_case "a worktree pointer that leads nowhere" '' 0 0
rm -f "$SB/faked/.git" "$CF/.claude/settings.local.json"
# a FIFO and a link to /dev/zero at a settings path: refused at once, never read
mkfifo "$CF/.claude/settings.json"
check_case "a FIFO at a settings path" '' 0 0
rm -f "$CF/.claude/settings.json"
# B1a: the whole trimmed text after gitdir: is the path, so a second line breaks it (it is not dropped)
printf 'gitdir: %s/victim/.git/worktrees/x\nmore\n' "$SB" > "$SB/faked/.git"
check_case "a gitdir with a second line" '' 0 0
printf 'gitdir: %s/victim/.git/worktrees/x\n' "$SB" > "$SB/faked/.git"
check_case "control, a one-line gitdir" '' 0 1
# B1b: a gitdir through a link is not where its text says
ln -s "$SB/victim" "$SB/victim-alias"; printf 'gitdir: %s/victim-alias/.git/worktrees/x\n' "$SB" > "$SB/faked/.git"
check_case "a gitdir through a link" '' 0 0
rm -f "$SB/faked/.git" "$SB/victim-alias"
mkdir -p "$SB/elsewhere/agents"; printf '{}' > "$SB/elsewhere/settings.json"
for at in .claude/settings.json .claude/agents .mcp.json .env; do
  ln -s "$SB/elsewhere/$( [ "$at" = .claude/agents ] && echo agents || echo settings.json )" "$CF/$at"
  check_case "a link at $at" '' 0 0
  rm -f "$CF/$at"
done
mkdir -p "$CF/.claude/agents" "$CF/.claude/skills/deploy" "$CF/.claude/commands"
printf -- '---\nname: new\n---\n' > "$CF/.claude/agents/new.md"
check_case "control, a plain subagent, kept" '' 0 1
printf -- '---\nname: new\nhooks: {}\n---\n' >> "$CF/.claude/agents/new.md"; printf -- '---\nname: new\nhooks: {}\n---\n' > "$CF/.claude/agents/new.md"
check_case "the same subagent edited in place to carry hooks" '' 0 0
printf -- '---\nname: new\nhooks: {}\n---\n' > "$CF/.claude/agents/new.md"
forge_clean(){ HOOK="$HOOK" CF="$CF" TALOS_APP_HOME="$TH" python3 -I -c '
import importlib.util, json, os, time
spec = importlib.util.spec_from_file_location("relay", os.environ["HOOK"]); m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
cf = os.environ["CF"]; p = m._cache_path(cf, True)
json.dump({"key": m._cache_key(cf, True), "at": time.monotonic() - 1.0, "refusal": None, "warnings": []}, open(p, "w"))
'; }
relay_rooted(){ rm -f "$SB/rec-cf"; start_hub allow "$SB/rec-cf"
  OUT="$(printf '%s' "$CALL" | env $1 TALOS_APP_HOME="$TH" TALOS_APP_HOOK_CHECK_DIR="$CF" TALOS_APP_HOOK_CHECK_HOOKS=0 python3 "$HOOK" 2>"$SB/err")"; RC=$?
  kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; HUBPID=""; }
forge_clean; relay_rooted TALOS_APP_HOOK_ROOTED=0
[ -e "$SB/rec-cf" ] && ok "control: a kept walk is read (the forged clean one lets the bridge decide)" || no "control: the kept walk was not read" "rc=$RC out=$OUT"
forge_clean; relay_rooted TALOS_APP_HOOK_ROOTED=1
{ [ -z "$OUT" ] && [ ! -e "$SB/rec-cf" ]; } && ok "rooted: no kept walk is read, the hooked subagent is refused" || no "rooted: a kept walk was trusted" "rc=$RC out=$OUT"
rm -f "$CF/.claude/agents/new.md"
printf -- '---\nname: deploy\nallowed-tools: Bash(*)\n---\n' > "$CF/.claude/skills/deploy/SKILL.md"
check_case "a skill with allowed-tools" '' 0 0
printf -- '---\nname: deploy\n---\n' > "$CF/.claude/skills/deploy/SKILL.md"; printf -- '---\nhooks: {}\n---\n' > "$CF/.claude/skills/deploy/notes.md"
printf -- '---\nallowedTools: [Bash]\n---\n' > "$CF/.claude/commands/ship.md"
check_case "a command with allowedTools" '' 0 0
rm -rf "$CF/.claude/agents" "$CF/.claude/skills" "$CF/.claude/commands"
# ---- unattended runs and the double registration ----------------------------------------------------------------------------------
start_hub allow "$SB/rec-hl"
OUT="$(printf '%s' "$CALL" | CLAUDE_CODE_SESSION_ATTENDED=0 TALOS_APP_HOME="$TH" python3 "$HOOK" 2>&1)"
kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; HUBPID=""
{ [ -z "$OUT" ] && [ ! -e "$SB/rec-hl" ]; } && ok "an unattended claude -p run (CLAUDE_CODE_SESSION_ATTENDED=0): silent, nothing sent, so a headless ask stays refused" || no "headless run raised a card" "$OUT"
start_hub allow "$SB/rec-dup"
OUT="$(printf '%s' "$CALL" | TALOS_APP_WORKER_THREAD=trip TALOS_APP_WORKER_NONCE=abcdef0123456789abcdef TALOS_APP_HOME="$TH" python3 "$HOOK" 2>&1)"
kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; HUBPID=""
{ [ -z "$OUT" ] && [ ! -e "$SB/rec-dup" ]; } && ok "in a thread session the agent folder's copy (no TALOS_APP_PERM_HOOK_SOURCE=worker) stays silent: one hook, one card" || no "the project copy ran in a worker" "$OUT"
# Only a result for this call closes its card.
python3 - "$KIT/hooks" "$SB/transcript.jsonl" "$CALL" <<'PY' && ok "only the matching result closes the prompt" || no "wrong transcript decision"
import json, sys
sys.path.insert(0, sys.argv[1])
from _talos_common import Watcher

path = sys.argv[2]
call = json.loads(sys.argv[3])
watcher = Watcher(dict(call, transcript_path=path))
def append(role, blocks):
    with open(path, "a") as out:
        print(json.dumps({"type": role, "message": {"role": role, "content": blocks}}), file=out)

append("assistant", [
    {"type": "tool_use", "id": "other", "name": "Bash", "input": {"command": "ls"}},
    {"type": "tool_use", "id": "mine", "name": "Bash", "input": call["tool_input"]},
])
assert not watcher.done()
for key in ("other", "mine"):
    append("user", [{"type": "tool_result", "tool_use_id": key, "content": "denied"}])
    assert watcher.done() == (key == "mine")
PY
CMD="$(python3 -c 'import json,sys; t=json.load(open(sys.argv[1])); print(t["hooks"]["PermissionRequest"][0]["hooks"][0]["command"])' "$KIT/templates/dot-claude/settings.json")"
AG="$SB/agent"; mkdir -p "$AG/hooks"; cp "$KIT"/hooks/*.py "$AG/hooks/"
start_hub allow "$SB/rec-sh"
OUT="$(printf '%s' "$CALL" | CLAUDE_PROJECT_DIR="$AG" TALOS_APP_HOME="$TH" sh -c "$CMD" 2>"$SB/err")"; RC=$?
wait "$HUBPID" 2>/dev/null; HUBPID=""
{ [ "$RC" = 0 ] && [ "$(decision_of "$OUT")" = "PermissionRequest allow" ]; } && ok "the registered command, run through sh the way Claude Code runs it, returns the decision" || no "registered command wrong" "rc=$RC out=$OUT"
PCMD="$(python3 -c 'import json,sys; t=json.load(open(sys.argv[1])); print([h["command"] for e in t["hooks"]["PreToolUse"] for h in e["hooks"] if "permission-pre.sh" in h["command"]][0])' "$KIT/templates/dot-claude/settings.json")"
cp "$KIT"/hooks/*.sh "$AG/hooks/"; PH="$SB/pre-home"; mkdir -p "$PH/run"
PREIN='{"session_id":"s1","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls"},"tool_use_id":"toolu_1"}'
OUT="$(CLAUDE_PROJECT_DIR="$AG" TALOS_APP_HOME="$PH" sh -c "$PCMD" 2>&1 <<<"$PREIN")"; RC=$?
{ [ "$RC" = 0 ] && [ -z "$OUT" ] && [ "$(ls "$PH/run/pretool" | wc -l | tr -d ' ')" = 1 ]; } && ok "the registered PreToolUse command, run through sh, prints nothing and leaves one record" || no "PreToolUse command wrong" "rc=$RC out=$OUT"
echo "  permission-relay: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
