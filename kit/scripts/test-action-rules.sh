#!/usr/bin/env bash
# test-action-rules.sh -- hooks/action-rules.py against the starter rules, a user rules file, approvals, and failure modes.
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
export XDG_STATE_HOME="$SB/state" XDG_CONFIG_HOME="$SB/cfg"
unset CHRONOS_RUN TALOS_UNATTENDED CHRONOS_CONFIG
A="$SB/agent"; mkdir -p "$A/hooks"; cp "$KIT"/hooks/*.py "$KIT"/hooks/action-rules.yaml "$A/hooks/"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

cat > "$SB/acct.py" <<'PY'
import os, pwd, runpy, sys
home = sys.argv[1]
real = pwd.getpwuid
pwd.getpwuid = lambda uid: (lambda e: type("E", (), {"pw_dir": home, "pw_name": e.pw_name})())(real(uid))
sys.argv = ["action-rules.py"] + sys.argv[2:]
if sys.argv[1] == "starter":
    import contextlib, io, json
    check = runpy.run_path("hooks/action-rules.py")["check"]
    for line in list(sys.stdin):
        want, command = line.rstrip().split(" ", 1)
        data = {"tool_name": "Bash", "cwd": "/tmp", "tool_input": {"command": command}}
        sys.stdin = io.StringIO(json.dumps(data))
        with contextlib.redirect_stdout(io.StringIO()) as output:
            check()
        result = json.loads(output.getvalue())
        got = result.get("hookSpecificOutput", {}).get("permissionDecision", "allow")
        assert got == want, (command, want, result)
else:
    runpy.run_path("hooks/action-rules.py", run_name="__main__")
PY
acct(){ python3 "$SB/acct.py" "${ACCT:-$HOME}" "$@"; }
# run <tool> <cwd> <command-or-path>  -> verdict word: allow | deny | ask
run() {
  local out
  local v="${3//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//$'\n'/\\n}"; v="${v//$'\t'/\\t}"      # a JSON string
  [ "$1" = Bash ] && v="\"command\":\"$v\"" || v="\"file_path\":\"$v\",\"content\":\"x\""
  out="$(printf '{"tool_name":"%s","cwd":"%s","tool_input":{%s}}' "$1" "$2" "$v" | ( cd "$A" && acct check 2>"$SB/err" ))"
  case "$out" in *'"deny"'*) echo deny ;; *'"ask"'*) echo ask ;; *) echo allow ;; esac
}
expect(){ local want="$1" label="$2" got="$3"; [ "$got" = "$want" ] && ok || no "$label (want $want, got $got)"; }
K1=pk; K1="${K1}ill"; K2=kill; K2="${K2}all"

echo "action-rules: Talos app tools are the kit's own channel"
expect allow "talos-app reply" "$(run mcp__talos-app__reply /tmp x)"
expect allow "unattended reply" "$(CHRONOS_RUN=1 run mcp__talos-app__reply /tmp x)"
expect ask   "talos-app send_x stays gated"   "$(run mcp__talos-app__send_x /tmp x)"
expect ask   "other server reply stays gated" "$(run mcp__other__reply /tmp x)"
(cd "$A" && acct starter) <<EOF && ok || no "starter action rules"
deny rm -rf ~
allow rm -rf ~/projects/old-build
deny git -C ~/repo push -f origin master
ask git push origin main
allow git push -u origin feat/main-nav
deny $K1 -f node
deny $K2 node
allow kill 12345
deny claude mcp list
ask cd infra && terraform apply -auto-approve
ask gh release create v1.0 --notes x
ask gh repo edit me/x --visibility public --accept-visibility-change-consequences
allow gh repo create x --private
ask gh api -X DELETE repos/o/r
ask gh api repos/o/r -f visibility='public'
allow gh api repos/o/r
ask gh auth switch -u someone
allow gh auth status
ask GH_TOKEN='a b' gh repo delete o/r --yes
ask cd site && NODE_ENV=production vercel --prod
EOF
python3 - "$A/hooks" <<'PY' && ok || no "the repo-delete match is slow on a crafted line, or the push after it is missed"
import importlib.util, re, sys, time
spec = importlib.util.spec_from_file_location("ar", sys.argv[1] + "/action-rules.py"); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
rules = {r["id"]: r for r in m.load_rules()}
text = "/tmp\n" + "(gh api repos/ " * 1500 + "; git push origin main"
t = time.process_time(); hit = re.search(rules["github-repo-public-or-delete"]["command"], text); dt = time.process_time() - t
assert not hit, "no delete in that line"
F = float(__import__("os").environ.get("TALOS_TEST_TIME_FACTOR") or 1)
assert dt < 1 * F, "took %.2fs" % dt
assert re.search(rules["push-to-main"]["command"], text), "push-to-main missed"
print("crafted line matched in %.3fs" % dt)
PY
expect ask   "push over a line break"         "$(run Bash /tmp $'git push \\\n  origin main')"
mkdir -p "$XDG_CONFIG_HOME/talos"
printf 'rules:\n  - id: my-vercel\n    decision: allow\n    tool: Bash\n    command: "\\\\nvercel --prod$"\n  - id: my-make\n    decision: never\n    tool: Bash\n    command: "\\\\nmake ship"\n' > "$XDG_CONFIG_HOME/talos/action-rules.yaml"
expect allow "my allow, as written"           "$(run Bash /tmp 'vercel --prod')"
expect ask   "my allow, another spelling"     "$(run Bash /tmp 'NODE_ENV=production vercel --prod')"
expect deny  "my never, another spelling"     "$(run Bash /tmp "WHO='a b' make ship")"
rm -f "$XDG_CONFIG_HOME/talos/action-rules.yaml"
expect ask   "connector send"                 "$(run mcp__claude_ai_Slack__slack_send_message /tmp '')"
expect ask   "connector delete"               "$(run mcp__claude_ai_Google_Drive__trash_file /tmp '')"
expect allow "connector read"                 "$(run mcp__claude_ai_Slack__slack_read_channel /tmp '')"
echo "action-rules: one-use approvals"
( cd "$A" && acct approve deploy-or-publish 5 "user said yes in chat" >/dev/null )
expect allow "approved once"                  "$(run Bash /tmp 'npm publish')"
expect ask   "approval consumed"              "$(run Bash /tmp 'npm publish')"
( cd "$A" && acct approve deploy-or-publish 5 "" >/dev/null 2>&1 ); rc=$?
[ "$rc" -ne 0 ] && ok || no "approval without a note was accepted"
( cd "$A" && acct approve own-channel-reply 5 "x" >/dev/null 2>&1 ); rc=$?
[ "$rc" -ne 0 ] && ok || no "approve accepted a rule that is not an ask rule"
( cd "$A" && acct approve push-to-main 5 "yes" >/dev/null )
python3 - "$XDG_STATE_HOME" <<'PY'
import glob, json, sys, time
for p in glob.glob(sys.argv[1] + "/talos/*/approvals/push-to-main.json"):
    d = json.load(open(p)); d["until"] = time.time() - 5; json.dump(d, open(p, "w"))
PY
expect ask   "an expired approval does not count" "$(run Bash /tmp 'git push origin main')"

echo "action-rules: with the Talos app, only the owner's tap (the bridge's answer) approves (audit item 28)"
rm -rf "$XDG_STATE_HOME"/talos/*/asks "$XDG_STATE_HOME"/talos/*/approvals 2>/dev/null
TH="$SB/talos-app"; mkdir -p "$TH/run"; echo '{}' > "$TH/config.json"
cat > "$SB/fakehub.py" <<'PY'
import json, os, socket, sys
home, as_bridge = sys.argv[1], sys.argv[2] == "1"
path = os.path.join(home, "run", "hub.sock")
try: os.unlink(path)
except FileNotFoundError: pass
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(path); s.listen(8)
json.dump({"pid": os.getpid() if as_bridge else 1}, open(os.path.join(home, "bridge.pid"), "w"))
open(os.path.join(home, "up"), "w").close()
ok = set()
key = lambda m: json.dumps([m.get("rule"), m.get("tool_name"), m.get("tool_input"), m.get("cwd"), m.get("thread_id")], sort_keys=True)
while True:
    c, _ = s.accept(); buf = b""
    while b"\n" not in buf:
        d = c.recv(65536)
        if not d: break
        buf += d
    if not buf: c.close(); continue
    m = json.loads(buf.split(b"\n")[0])
    open(os.path.join(home, "got.jsonl"), "a").write(json.dumps(m) + "\n")
    mode = open(os.path.join(home, "mode")).read().strip() if os.path.exists(os.path.join(home, "mode")) else "allow"
    if m["t"] == "ask_rule":
        d = {"allow": "allow", "always": "allow", "deny": "deny"}.get(mode, "none")
        if d == "allow": ok.add(key(m))
        r = {"decision": d, "reason": "always" if mode == "always" else ("owner" if d != "none" else mode)}
    elif m["t"] == "rule_take":
        k = key(m); r = {"decision": "allow" if k in ok else "none", "reason": "owner"}; ok.discard(k)
    elif m["t"] == "rule_notice":
        if mode == "stall": __import__("time").sleep(5)
        r = {"decision": "none", "reason": "told"}
    else:
        r = {"decision": "none", "reason": "?"}
    try:                        # a hook that gave up (its notice budget, the "stall" mode) has closed its end: not the hub's death
        c.sendall((json.dumps(dict(r, t="rule_result", id=m["id"])) + "\n").encode())
    except OSError:
        pass
    c.close()
PY
hub(){ rm -f "$TH/up" "$TH/got.jsonl"; python3 "$SB/fakehub.py" "$TH" "${1:-1}" & HUBPID=$!; for _ in $(seq 50); do [ -e "$TH/up" ] && break; sleep 0.1; done; }
unhub(){ kill "$HUBPID" 2>/dev/null; wait "$HUBPID" 2>/dev/null; }
app(){ TALOS_APP_HOME="$TH" "$@"; }
pub(){ python3 -c 'import json,sys;print(json.dumps({"tool_name":"Bash","cwd":"/srv/app","tool_input":{"command":sys.argv[1],"description":"publish it"}}))' "${1:-npm publish}" | ( cd "$A" && app acct check ); }
verdict(){ case "$1" in *'"deny"'*) echo deny ;; *'"ask"'*) echo ask ;; *) echo allow ;; esac; }
hub 1
out="$(pub)"; expect ask "app: the rule stops the call" "$(verdict "$out")"
# a session writing the old approval file itself: does not count with the app
SDIR="$(cd "$A" && python3 -c 'import sys; sys.path.insert(0,"hooks"); import _talos_common as C; print(C.state_dir())')"
mkdir -p "$SDIR/approvals"; python3 -c 'import json,sys,time; json.dump({"until":time.time()+600,"note":"yes"},open(sys.argv[1],"w"))' "$SDIR/approvals/deploy-or-publish.json"
expect ask "app: an approval file a session wrote does not count" "$(verdict "$(pub)")"
echo deny > "$TH/mode"
out="$( cd "$A" && app acct approve deploy-or-publish 2>&1 )"; rc=$?
[ $rc -ne 0 ] && grep -q 'denied' <<<"$out" && ok || no "a Deny on the card did not refuse approve" "$out"
expect ask "app: nothing approved after a Deny" "$(verdict "$(pub)")"
echo allow > "$TH/mode"
out="$( cd "$A" && app acct approve deploy-or-publish 2>&1 )"; [ $? -eq 0 ] && ok || no "approve refused the owner's tap" "$out"
python3 - "$TH/got.jsonl" <<'PY' && ok || no "approve did not send the stopped call exactly"
import json, sys
m = [json.loads(l) for l in open(sys.argv[1]) if '"ask_rule"' in l][-1]
assert m["rule"] == "deploy-or-publish" and "kind" not in m and m["cwd"] == "/srv/app", m
assert m["tool_name"] == "Bash" and m["tool_input"] == {"command": "npm publish", "description": "publish it"}, m
assert "thread_id" not in m and "nonce" not in m, m
PY
expect ask   "app: a different call is not the approved one" "$(verdict "$(pub 'npm publish --tag next')")"
expect allow "app: the approved call goes through once"     "$(verdict "$(pub)")"
expect ask   "app: and only once"                           "$(verdict "$(pub)")"
# a connector send: the call goes to the bridge whole, with no kind (the bridge decides email from the tool)
python3 -c 'import json;print(json.dumps({"tool_name":"mcp__gmail__send_message","tool_input":{"to":"a@example.com"}}))' | ( cd "$A" && app acct check ) >/dev/null
echo allow > "$TH/mode"; ( cd "$A" && app acct approve send-or-publish-via-connector >/dev/null 2>&1 )
tail -1 "$TH/got.jsonl" | grep -q '"mcp__gmail__send_message"' && ! tail -1 "$TH/got.jsonl" | grep -q '"kind"' && ok || no "the connector send was not sent whole, without a kind" "$(tail -1 "$TH/got.jsonl")"
python3 -c 'import json;print(json.dumps({"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"gh repo edit me/x --visibility public"}}))' | ( cd "$A" && app acct check ) >/dev/null
grep '"rule_take"' "$TH/got.jsonl" | tail -1 | grep -q '"kind"' && no "the public-repo check sent a kind" || ok
( cd "$A" && app acct approve github-repo-public-or-delete >/dev/null 2>&1 )
tail -1 "$TH/got.jsonl" | grep -q '"github-repo-public-or-delete"' && ! tail -1 "$TH/got.jsonl" | grep -q '"kind"' && ok || no "a public repo asked with a kind" "$(tail -1 "$TH/got.jsonl")"
# a thread session proves itself; one with no nonce asks for nothing
pub >/dev/null
( cd "$A" && TALOS_APP_WORKER_THREAD=th1 TALOS_APP_WORKER_NONCE=0123456789abcdef0123 app acct approve deploy-or-publish >/dev/null 2>&1 )
tail -1 "$TH/got.jsonl" | grep -q '"thread_id": "th1"' && tail -1 "$TH/got.jsonl" | grep -q '"nonce"' && ok || no "a thread session's request has no proof" "$(tail -1 "$TH/got.jsonl")"
expect ask "app: a thread's approval is not main's" "$(verdict "$(pub)")"
n="$(wc -l < "$TH/got.jsonl")"
out="$( cd "$A" && TALOS_APP_WORKER_THREAD=th1 TALOS_APP_WORKER_NONCE= app acct approve deploy-or-publish 2>&1 )"; [ $? -ne 0 ] && [ "$(wc -l < "$TH/got.jsonl")" = "$n" ] && ok || no "a thread session with no nonce sent a request" "$out"
unhub
# a listener that is not the bridge in bridge.pid never sees the call, and approves nothing
hub 0; pub >/dev/null
out="$( cd "$A" && app acct approve deploy-or-publish 2>&1 )"; [ $? -ne 0 ] && grep -q "can't be reached" <<<"$out" && ok || no "approve trusted a socket that is not the bridge" "$out"
[ ! -s "$TH/got.jsonl" ] && ok || no "a stand-in listener was sent the call" "$(cat "$TH/got.jsonl")"
unhub
# no bridge at all: no approval, the action keeps asking
expect ask "app, bridge down: still asks" "$(verdict "$(pub)")"
out="$( cd "$A" && app acct approve deploy-or-publish 2>&1 )"; [ $? -ne 0 ] && ok || no "approve went through with no bridge" "$out"
# the app found at the account home without TALOS_APP_HOME (the hook's own environment)
mkdir -p "$SB/acct/.config/talos/app"; echo '{}' > "$SB/acct/.config/talos/app/config.json"
python3 -c 'import json,sys,time; json.dump({"until":time.time()+600,"note":"yes"},open(sys.argv[1],"w"))' "$SDIR/approvals/deploy-or-publish.json"
out="$(python3 -c 'import json;print(json.dumps({"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"npm publish"}}))' | ( cd "$A" && HOME="$SB/acct" ACCT="$SB/acct" acct check ))"
expect ask "the app at the account home: a file approval does not count" "$(verdict "$out")"
rm -rf "$SB/acct" "$SDIR/approvals"
rm -rf "$XDG_STATE_HOME"/talos/*/asks "$XDG_STATE_HOME"/talos/*/approvals 2>/dev/null
echo "action-rules: approve with HOME moved off the account's home is refused, not treated as no Talos app"
out="$( cd "$A" && ACCT="$SB/the-real-home" acct approve deploy-or-publish 5 "yes" 2>&1 )"; [ $? -ne 0 ] && grep -q 'HOME is not this account' <<<"$out" && ok || no "a moved HOME took the no-app path" "$out"
printf 'rules:\n  - id: my-ask-rm\n    decision: ask\n    tool: Bash\n    command: "rm -rf"\n' > "$XDG_CONFIG_HOME/talos/action-rules.yaml"
expect deny  "a user ask rule does not beat a starter never rule" "$(run Bash /tmp 'rm -rf ~')"
expect ask   "a user ask rule still asks where no never rule matches" "$(run Bash /tmp 'rm -rf build')"
printf 'rules:\n  - id: my-allow-rm\n    decision: allow\n    tool: Bash\n    command: "rm -rf ~$"\n' > "$XDG_CONFIG_HOME/talos/action-rules.yaml"
expect allow "a user allow still carves an exception out of a starter never" "$(run Bash /tmp 'rm -rf ~')"
rm -f "$XDG_CONFIG_HOME/talos/action-rules.yaml"
cp "$A/hooks/action-rules.yaml" "$SB/shipped.keep"
CALLJ='{"tool_name":"Bash","cwd":"/srv/app","tool_input":{"command":"npm publish"}}'
chk(){ # $1 = env assignments (may be empty), the call on stdin of printf -> "<stdout>|<exit code>"
  local out rc
  out="$(printf '%s' "$CALLJ" | ( cd "$A" && env $1 python3 "$SB/acct.py" "$HOME" check 2>"$SB/err" ))"; rc=$?
  printf '%s|%s' "$(printf '%s' "$out" | tr -d '\n')" "$rc"; }
UFILE="$XDG_CONFIG_HOME/talos/action-rules.yaml"
unreadable_case() {
  local live un
  live="$(chk "$2")"; un="$(chk "CHRONOS_RUN=1 $2")"
  { [ "$(verdict "${live%|*}")" = ask ] && [ "${live##*|}" = 0 ]; } && ok || no "$1: live did not ASK with exit 0" "$live"
  { [ "$(verdict "${un%|*}")" = deny ] && [ "${un##*|}" = 0 ]; } && ok || no "$1: unattended did not DENY with exit 0" "$un"
 }
mkdir -p "$SB/noyaml"
printf 'raise ImportError\n' > "$SB/noyaml/yaml.py"
expect deny "without PyYAML" "$(PYTHONPATH="$SB/noyaml" run Bash /tmp 'rm -rf ~')"
python3 - "$A/hooks" <<'PY' && ok || no "parse_rules: a wrong shape, a disagreement or a SystemExit from PyYAML was not an error (or an agreeing file was)"
import importlib.util, sys, types
spec = importlib.util.spec_from_file_location("ar", sys.argv[1] + "/action-rules.py")
ar = importlib.util.module_from_spec(spec); spec.loader.exec_module(ar)
def with_yaml(ret, text):
    m = types.ModuleType("yaml")
    def safe_load(t):
        if isinstance(ret, BaseException): raise ret
        return ret
    m.safe_load = safe_load
    sys.modules["yaml"] = m
    try: return ar.parse_rules(text)
    finally: del sys.modules["yaml"]
def without_yaml(text):
    sys.modules["yaml"] = None                  # `import yaml` raises ImportError
    try: return ar.parse_rules(text)
    finally: del sys.modules["yaml"]
def fails(fn, *want):
    try: fn()
    except ValueError as e:
        assert all(w in str(e) for w in want), (want, str(e))
        return
    raise AssertionError("no error: %r" % (want,))
body = "rules:\n  - id: a\n    decision: ask\n    tool: Bash\n    why: %s\n"
def rule(why): return {"rules": [{"id": "a", "decision": "ask", "tool": "Bash", "why": why}]}
# a wrong shape that PyYAML reads without an error: every owner never would be off
fails(lambda: with_yaml({}, body % "x"), "rules")
fails(lambda: without_yaml("rule:\n  - id: a\n"), "line 1")
fails(lambda: with_yaml(rule("x"), body % "'x' # c"), "must agree", "why")
fails(lambda: with_yaml(SystemExit(0), body % "x"), "PyYAML")
PY
rm -f "$UFILE"
rm -f "$A/hooks/action-rules.yaml"
unreadable_case "missing shipped rules" ""
cp "$SB/shipped.keep" "$A/hooks/action-rules.yaml"
printf 'rules:\n  - id: broken\n    decision: never\n    tool: Bash\n    command: "(unclosed"\n  - id: after-broken\n    decision: never\n    tool: Bash\n    command: "dangerous-thing"\n' > "$UFILE"
unreadable_case "bad owner regex" ""
echo "action-rules: one notice to the owner per unreadable file and content"
rm -f "$XDG_STATE_HOME"/talos/*/action-rules-notified.json
hub 1
APPENV="TALOS_APP_HOME=$TH"
nn(){ grep -c '"rule_notice"' "$TH/got.jsonl" 2>/dev/null || true; }
printf 'rules:\n  this is not a rule\n' > "$UFILE"
chk "$APPENV" >/dev/null
[ "$(nn)" = 1 ] && ok || no "the first bad call did not send exactly one notice" "$(cat "$TH/got.jsonl")"
python3 - "$TH/got.jsonl" <<'PY' && ok || no "the notice has the wrong shape (file, line, content hash, unattended; no command text)"
import json, re, sys
m = [json.loads(l) for l in open(sys.argv[1]) if '"rule_notice"' in l][-1]
assert m["file"] == "user" and m["line"] == 2 and re.fullmatch(r"[0-9a-f]{64}", m["hash"]) and m["unattended"] is False, m
assert set(m) <= {"t", "id", "pid", "file", "line", "hash", "unattended"} and "npm publish" not in json.dumps(m), m
PY
chk "$APPENV" >/dev/null; chk "CHRONOS_RUN=1 $APPENV" >/dev/null
[ "$(nn)" = 1 ] && ok || no "the same file, asked again (live and unattended), sent another notice" "$(nn)"
unhub
rm -f "$XDG_CONFIG_HOME/talos/action-rules.yaml"
out="$(python3 -c 'import json;print(json.dumps({"tool_name":"Bash","cwd":"/tmp","tool_input":{"command":"npm publish"}}))' | ( cd "$A" && CHRONOS_RUN=1 python3 hooks/action-rules.py check ))"
case "$out" in *'"deny"'*) ok ;; *) no "an ask must become a deny when unattended" "$out" ;; esac
python3 - "$A" <<'PY' && ok || no "a closed stdout: a deny or ask did not exit 2, or an allow did not exit 0 (or a traceback)"
import json, os, subprocess, sys
bad = []
for cmd, env, want in (("ls", {}, 0), ("rm -rf ~", {}, 2), ("npm publish", {}, 2), ("npm publish", {"CHRONOS_RUN": "1"}, 2),
                       ("npm publish", {"TALOS_ACTION_RULES_OFF": "1"}, 0)):
    r, w = os.pipe(); os.close(r)
    p = subprocess.run([sys.executable, "hooks/action-rules.py", "check"], cwd=sys.argv[1], stdout=w, stderr=subprocess.PIPE,
                       input=json.dumps({"tool_name": "Bash", "cwd": "/tmp", "tool_input": {"command": cmd}}).encode(),
                       env=dict(os.environ, **env))
    os.close(w)
    if p.returncode != want or b"Traceback" in p.stderr or b"Exception ignored" in p.stderr:
        bad.append("%r %r: exit %d (want %d) %s" % (cmd, env, p.returncode, want, p.stderr.decode()[-120:].strip()))
assert not bad, bad
PY
echo "  action-rules: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
