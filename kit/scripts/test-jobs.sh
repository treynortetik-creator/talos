#!/usr/bin/env bash
# test-jobs.sh -- do the shipped Chronos jobs behave? Runs the real talos-jobs.py against a throwaway HOME.
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
TJ="$KIT/scripts/talos-jobs.py"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME/.config/chronos"
talos_test_sandbox "$SB"
export CHRONOS_CONFIG="$HOME/.config/chronos/config.json"
printf '{\n "workspace": "%s",\n "jobs_file": "~/.config/chronos/jobs.json",\n "jobs_dir": "~/.config/chronos/jobs"\n}\n' "$SB/agent" > "$CHRONOS_CONFIG"
mkdir -p "$SB/agent/.claude"
# a user job that must survive everything below
cat > "$HOME/.config/chronos/jobs.json" <<'JSON'
[{"id":"my-own-job","name":"Mine","description":"x","time":"09:00","days":"daily","catchup_min":60,"enabled":true,"in_session":false,"notify":"failure","once":null,"created":"2026-01-01T00:00:00","updated":"2026-01-01T00:00:00"}]
JSON
mkdir -p "$HOME/.config/chronos/jobs/my-own-job"; echo "my prompt" > "$HOME/.config/chronos/jobs/my-own-job/prompt.md"
JF="$HOME/.config/chronos/jobs.json"; JD="$HOME/.config/chronos/jobs"
export CHRONOS_LAUNCHAGENTS_DIR="$HOME/Library/LaunchAgents"; mkdir -p "$CHRONOS_LAUNCHAGENTS_DIR"
export CHRONOS_SYSTEMD_DIR="$HOME/.config/systemd/user"; mkdir -p "$CHRONOS_SYSTEMD_DIR"
mkplist(){ # $1 = runtime dir, $2 = version ("" = leave no lib file)
  mkdir -p "$1/lib" "$1/bin"; rm -f "$1/lib/chronoslib.py"; [ -n "$2" ] && printf 'VERSION = "%s"\n' "$2" > "$1/lib/chronoslib.py"
  python3 - "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist" "$1" <<'PY'
import plistlib,sys
plistlib.dump({"Label":"io.github.chronos.tick","ProgramArguments":["/bin/bash",sys.argv[2]+"/bin/chronos-tick.sh"]},open(sys.argv[1],"wb"))
PY
  # on Linux the tick is Chronos's systemd user timer: its service names the same script (what Chronos's install.sh writes)
  printf '[Service]\nType=oneshot\nExecStart=/bin/bash "%s/bin/chronos-tick.sh"\nKillMode=process\n' "$1" > "$CHRONOS_SYSTEMD_DIR/chronos-tick.service"
}
mkplist "$SB/rt" 0.2.2
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
[ "$(cat "$JD/my-own-job/prompt.md")" = "my prompt" ] && ok "the user's own job prompt is byte-identical" || no "the user's job prompt changed"

# 4. register is idempotent and never overwrites an edited prompt
echo "I EDITED THIS" >> "$JD/talos-morning-brief/prompt.md"
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
n=$(python3 -c 'import json,sys; print(sum(1 for j in json.load(open(sys.argv[1])) if j["id"].startswith("talos-")))' "$JF")
{ [ "$n" = 10 ] && grep -q "I EDITED THIS" "$JD/talos-morning-brief/prompt.md"; } && ok "re-registering adds nothing and keeps the user's prompt edit" || no "re-register duplicated jobs or clobbered an edit (jobs=$n)"

# 5. enable / disable
python3 "$TJ" enable talos-morning-brief --time 06:40 --days mon,wed,fri >/dev/null 2>&1
python3 - "$JF" <<'PY' && ok "enable sets enabled, time and days" || no "enable did not apply"
import json,sys
j={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-morning-brief"]
assert j["enabled"] is True and j["time"]=="06:40" and j["days"]=="mon,wed,fri"
PY
python3 "$TJ" enable talos-morning-brief --time 99:99 >/dev/null 2>&1 && no "enable accepted time 99:99" || ok "enable refuses an invalid time and saves nothing"
python3 "$TJ" disable talos-morning-brief >/dev/null 2>&1
python3 -c 'import json,sys; sys.exit(0 if not {x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-morning-brief"]["enabled"] else 1)' "$JF" && ok "disable switches the job off" || no "disable did not"

# 6. a corrupt jobs.json is refused, not overwritten
cp "$JF" "$SB/jobs.good"; printf '{not json' > "$JF"
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1 && no "register ran against a corrupt jobs.json" \
  || { [ "$(cat "$JF")" = '{not json' ] && ok "a corrupt jobs.json is refused and left exactly as it was" || no "corrupt jobs.json was modified"; }
cp "$SB/jobs.good" "$JF"

mkdir -p "$SB/fakechronos/hooks"; printf 'print("{}")\n' > "$SB/fakechronos/hooks/chronos-session-start.py"
cp "$KIT/templates/dot-claude/settings.json" "$SB/agent/.claude/settings.json"
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
c=$(grep -c 'chronos-session-start.py' "$SB/agent/.claude/settings.json")
[ "$c" = 1 ] && ok "hook-add registers the Chronos hook exactly once" || no "Chronos hook registered $c times"
python3 - "$SB/agent/.claude/settings.json" <<'PYEOF'
import json, sys
p = sys.argv[1]
c = json.load(open(p))
for e in c["hooks"]["SessionStart"]:
    for h in e["hooks"]:
        if "chronos-session-start.py" in h["command"]:
            h["command"] = "python3 /owner/own/hooks/chronos-session-start.py"
json.dump(c, open(p, "w"), indent=2)
PYEOF
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" --replace-from "$SB/oldchronos" >/dev/null 2>&1
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
{ grep -q '/owner/own/hooks/chronos-session-start.py' "$SB/agent/.claude/settings.json" && ! grep -q "$SB/fakechronos/hooks" "$SB/agent/.claude/settings.json"; } \
  && ok "hook-add never repoints a Chronos hook of the owner's own" || no "the owner's own Chronos hook was repointed"
# hook-remove leaves the owner's own Chronos hook alone (#1631), whatever it names
python3 "$TJ" hook-remove --agent-dir "$SB/agent" >/dev/null 2>&1
{ grep -q '/owner/own/hooks/chronos-session-start.py' "$SB/agent/.claude/settings.json" && grep -q 'pre-tool-guard.py' "$SB/agent/.claude/settings.json"; } \
  && ok "hook-remove never removes a Chronos hook of the owner's own" || no "hook-remove removed the owner's own Chronos hook"
# 8. unregister removes only talos-*, prompts and all
python3 "$TJ" unregister >/dev/null 2>&1
python3 - "$JF" <<'PY' && ok "unregister removes every talos-* job and keeps the user's" || no "unregister left talos jobs or removed others"
import json,sys
ids=[j["id"] for j in json.load(open(sys.argv[1]))]
assert ids==["my-own-job"], ids
PY
{ [ ! -d "$JD/talos-morning-brief" ] && [ -f "$JD/my-own-job/prompt.md" ]; } && ok "unregister deletes the Talos prompt folders only" || no "prompt folders wrong after unregister"

cnt(){ python3 -c 'import json,sys; print(sum(1 for j in json.load(open(sys.argv[1])) if j["id"].startswith("talos-")))' "$JF"; }
rm -f "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist"
python3 - "$TJ" <<'PY' && ok "no restricted job without a supported Mac timer" || no "unsafe scheduler allowed"
import os, runpy, sys
blocked = runpy.run_path(sys.argv[1])["restricted_blocker"]
assert blocked()
os.remove(os.path.join(os.environ["CHRONOS_SYSTEMD_DIR"], "chronos-tick.service"))
assert blocked()
PY
mkplist "$SB/rt" 0.2.0
out="$(python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"; n=$(cnt)
{ [ "$n" = 0 ] && <<<"$out" grep -q 'SKIPPED talos-memory-index' && <<<"$out" grep -q 'command jobs need 0.2.1' && <<<"$out" grep -q 'SKIPPED talos-morning-brief.*restricted jobs need 0.2.2'; } \
  && ok "on Chronos 0.2.0 the command job and every restricted job are skipped with a message (nothing registers silently unrestricted)" || no "old-Chronos gate wrong (jobs=$n)" "$out"
python3 "$TJ" unregister >/dev/null 2>&1
mkplist "$SB/rt" 0.2.2
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1; n=$(cnt)
[ "$n" = 10 ] && ok "on Chronos 0.2.2 all ten register" || no "0.2.2 registered $n jobs (want 10)"
mkplist "$SB/rt" 0.2.1
python3 "$TJ" enable talos-state-sweep >/dev/null 2>&1 && no "enable switched on a restricted job under Chronos 0.2.1" || ok "enable refuses a restricted job when Chronos is older than 0.2.2"
python3 "$TJ" access talos-state-sweep --restricted --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1 && no "access --restricted accepted on 0.2.1" || ok "access --restricted refuses on an old Chronos"
python3 "$TJ" unregister >/dev/null 2>&1
mkplist "$SB/rt" 0.2.2
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" "$SB/agent" <<'PY' && ok "the restricted Claude jobs register restricted, with their tool list rendered for the agent folder" || no "restricted registration wrong"
import json,sys
d={j["id"]:j for j in json.load(open(sys.argv[1]))}; A=sys.argv[2]
for i in ("talos-morning-brief","talos-state-sweep"):
    j=d[i]; assert j["restricted"] is True and j["allowed_tools"], i
    assert not any("{{" in t for t in j["allowed_tools"]), j["allowed_tools"]
    assert "Bash" not in j["allowed_tools"], "bare Bash"          # no unrestricted shell, ever
    assert not any(t in ("Read","Grep","Glob") for t in j["allowed_tools"]), "a bare read tool can read the whole disk"
    assert all("%s(/%s/**)" % (b, A) in j["allowed_tools"] for b in ("Read","Grep","Glob")), "read tools must be scoped to the agent folder"
    assert not any(t.startswith(("WebFetch","WebSearch","mcp__")) for t in j["allowed_tools"]), j["allowed_tools"]
    for t in j["allowed_tools"]:
        if t.startswith("Bash("): assert t.startswith("Bash(date)") or ("/scripts/" in t and A in t and not t.endswith(":*)")), t   # an exact command naming a kit script
        if t.startswith("Edit("): assert t.startswith(("Edit(/"+A+"/", "Edit(/"+__import__("os").path.realpath(A)+"/")), t                   # scoped inside the agent folder (or its resolved spelling)
assert "restricted" not in d["talos-memory-index"] and d["talos-memory-index"]["kind"]=="command"
assert "Edit(/%s/memory/briefs/**)" % A in d["talos-morning-brief"]["allowed_tools"]
assert not any(t.startswith("Edit") for t in d["talos-state-sweep"]["allowed_tools"]), "a read-only job has a write tool"
dc = d["talos-dream-cycle"]
assert dc["restricted"] is True and dc["enabled"] is False and dc["notify"] == "failure", "dream cycle must ship disabled, restricted, failure-only notify"
RA = __import__("os").path.realpath(A)
assert all(t.startswith(tuple("%s(/%s/memory/dream/" % (w, x) for w in ("Edit", "Write") for x in (A, RA))) for t in dc["allowed_tools"] if t.startswith(("Edit", "Write"))), "dream cycle may write only under memory/dream/"
assert not any("wiki" in t for t in dc["allowed_tools"] if t.startswith(("Edit", "Write"))), "the dream cycle model must not hold a wiki write tool (the apply script writes the wiki)"
assert not any(t.split("(")[0] in ("Agent", "Task", "WebFetch", "WebSearch") for t in dc["allowed_tools"]), "no sub-agents or web"
for w in ("am", "mid", "pm", "eve"):
    j = d["talos-watch-" + w]
    assert j["kind"] == "command" and j["enabled"] is False and "restricted" not in j and "--job " + w in j["command"] and A in j["command"], w
PY
# 8f. the opt-out and the way back
python3 "$TJ" access talos-state-sweep --full --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" <<'PY' && ok "access --full records restricted:false and drops the tool list (documented opt-out)" || no "access --full wrong"
import json,sys
j={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-state-sweep"]
assert j["restricted"] is False and "allowed_tools" not in j
PY
python3 "$TJ" access talos-state-sweep --restricted --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" "$SB/agent" <<'PY' && ok "access --restricted puts the shipped tool list back" || no "access --restricted wrong"
import json,sys
j={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-state-sweep"]
assert j["restricted"] is True and "Bash(bash %s/scripts/talos-py.sh %s/scripts/state-sweep.py)" % (sys.argv[2], sys.argv[2]) in j["allowed_tools"]
PY
# 8g. allow: exact read-only MCP tools only
python3 "$TJ" allow talos-morning-brief mcp__mail__search_threads mcp__calendar__list_events >/dev/null 2>&1
python3 - "$JF" <<'PY' && ok "allow adds exact MCP tools and the ToolSearch loader they need" || no "allow wrong"
import json,sys
t={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-morning-brief"]["allowed_tools"]
assert "mcp__mail__search_threads" in t and "mcp__calendar__list_events" in t and "ToolSearch" in t, t
PY
for bad in mcp__mail__send_message "mcp__mail__*" Bash; do
  python3 "$TJ" allow talos-morning-brief "$bad" >/dev/null 2>&1 && no "allow accepted $bad" || ok "allow refuses $bad"
done
python3 "$TJ" allow talos-morning-brief mcp__mail__send_message --allow-write-tools >/dev/null 2>&1 && ok "allow --allow-write-tools overrides the read-only check (explicit)" || no "override flag did not work"
python3 "$TJ" allow talos-morning-brief mcp__mail__send_message --remove >/dev/null 2>&1; python3 "$TJ" allow talos-morning-brief mcp__calendar__list_events --remove >/dev/null 2>&1
python3 -c 'import json,sys; t={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-morning-brief"]["allowed_tools"]; sys.exit(0 if "mcp__calendar__list_events" not in t and "mcp__mail__send_message" not in t else 1)' "$JF" && ok "allow --remove takes a tool back out" || no "remove did not work"
python3 "$TJ" unregister >/dev/null 2>&1

mkdir -p "$SB/old111/jobs"
git -C "$KIT" rev-parse --git-dir >/dev/null 2>&1 && git -C "$KIT" cat-file -e 1f01d8b:jobs/jobs.json 2>/dev/null && {
  for f in jobs.json talos-morning-brief/prompt.md talos-morning-brief/guard.md talos-state-sweep/prompt.md talos-state-sweep/guard.md; do
    mkdir -p "$SB/old111/jobs/$(dirname "$f")"; git -C "$KIT" show "1f01d8b:jobs/$f" > "$SB/old111/jobs/$f"; done
  python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$SB/old111" --full-access >/dev/null 2>&1
  # a 1.1.1 registration has no restricted key at all: emulate it
  python3 - "$JF" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    j.pop("restricted",None); j.pop("allowed_tools",None)
    if j["id"]=="talos-state-sweep": j["in_session"]=True       # a 1.1.1 user may have armed this job in live sessions
json.dump(d,open(p,"w"))
PY
  echo "MY OWN EDIT" >> "$JD/talos-state-sweep/prompt.md"
  out="$(python3 "$TJ" harden --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"
  python3 - "$JF" <<'PY' && ok "harden makes every 1.1.1 Claude job restricted with the shipped tool list" || no "harden did not restrict" "$out"
import json,sys
d={j["id"]:j for j in json.load(open(sys.argv[1]))}
assert all(d[i]["restricted"] is True and d[i]["allowed_tools"] for i in ("talos-morning-brief","talos-state-sweep"))
assert "restricted" not in d["talos-memory-index"]
PY
  { grep -q 'MY OWN EDIT' "$JD/talos-state-sweep/prompt.md" && <<<"$out" grep -q 'prompt.md KEPT'; } && ok "harden keeps a prompt the user edited, and says so" || no "harden overwrote or hid an edited prompt" "$out"
  python3 - "$JF" "$TJ" <<'PY' && ok "harden switches in_session OFF on a job that had it (restricted + in_session is invalid: Chronos would skip it and the UI would refuse to save it) and every hardened job validates" || no "harden left restricted + in_session, or an invalid job" "$out"
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("tj", sys.argv[2]); tj = importlib.util.module_from_spec(spec); spec.loader.exec_module(tj)
d = json.load(open(sys.argv[1])); by = {x["id"]: x for x in d}
assert by["talos-state-sweep"]["restricted"] is True and by["talos-state-sweep"]["in_session"] is False, by["talos-state-sweep"]
bad = [(x["id"], tj.check_job(x)) for x in d if x["id"].startswith("talos-") and tj.check_job(x)]
assert not bad, bad
PY
  python3 "$TJ" unregister >/dev/null 2>&1
} || echo "  skip harden test (needs the kit's git history for the 1.1.1 files)"
SN="$SB/snap"; rm -rf "$SN"; mkdir -p "$SN/scripts" "$SN/memory" "$SN/wiki" "$SN/.learnings"; cp "$KIT/scripts/weekly-snapshot.sh" "$SN/scripts/"
sn() { ( cd "$SN" && bash scripts/weekly-snapshot.sh 2>&1 ); }
out="$(sn)"; rc=$?; { [ "$rc" = 0 ] && <<<"$out" grep -q 'not a git repository'; } && ok "snapshot script: outside a git repository it says so, exits 0 and never runs git init" || no "snapshot without a repo wrong (rc=$rc)" "$out"
[ ! -d "$SN/.git" ] && ok "snapshot script: it did not create a repository" || no "snapshot ran git init"
( cd "$SN" && git init -q . && git config user.email t@t && git config user.name t && echo base > memory/a.md && echo other > other.txt && git add -A && git commit -q -m base )
echo more >> "$SN/memory/a.md"; echo note > "$SN/wiki/n.md"; echo l > "$SN/.learnings/l.md"; echo "UNRELATED" > "$SN/other.txt"; ( cd "$SN" && git add other.txt )
out="$(sn)"; rc=$?
c="$(git -C "$SN" show --stat --format=%s HEAD | head -1)"
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 3 file' && <<<"$c" grep -q '^weekly snapshot 20'; } && ok "snapshot script: one local commit of memory, wiki and .learnings, titled 'weekly snapshot <date>'" || no "snapshot commit wrong (rc=$rc)" "$out"
git -C "$SN" show --name-only --format= HEAD | grep -q other.txt && no "snapshot swept in a file that was staged outside the three folders" || ok "snapshot script: something else already staged in the repo is NOT swept into the commit"
echo "SECRET=1" > "$SN/memory/.env"; echo x >> "$SN/memory/a.md"; before="$(git -C "$SN" rev-parse HEAD)"
out="$(sn)"; rc=$?; { [ "$rc" = 1 ] && <<<"$out" grep -q 'REFUSED' && [ "$(git -C "$SN" rev-parse HEAD)" = "$before" ] && ! git -C "$SN" diff --cached --name-only | grep -q '^memory/'; } && ok "snapshot script: a .env among the changes is refused BEFORE anything is staged or committed" || no ".env not refused (rc=$rc)" "$out"
rm -f "$SN/memory/.env"
# the .env.example exemption belongs to the .env pattern only: it must not let a personal/ path through
mkdir -p "$SN/memory/personal"; echo x > "$SN/memory/personal/x.env.example"; before="$(git -C "$SN" rev-parse HEAD)"; out="$(sn)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'personal/x.env.example' && [ "$(git -C "$SN" rev-parse HEAD)" = "$before" ]; } && ok "snapshot script: memory/personal/x.env.example is still refused (the .env.example exemption does not apply to personal/)" || no "personal/x.env.example was not refused (rc=$rc)" "$out"
rm -rf "$SN/memory/personal"; echo y > "$SN/memory/ok.env.example"
out="$(sn)"; rc=$?; { [ "$rc" = 0 ] && <<<"$out" grep -q 'committed'; } && ok "snapshot script: a plain .env.example outside personal/ is allowed" || no ".env.example wrongly refused (rc=$rc)" "$out"
# an existing-but-EMPTY folder next to a changed one must not break the snapshot ("pathspec did not match")
sn() { ( cd "${SNX:-$SN}" && bash scripts/weekly-snapshot.sh 2>&1 ); }
# a parent repository must not be committed into: the repository has to BE the agent folder
PAR="$SB/par"; rm -rf "$PAR"; mkdir -p "$PAR/agent/scripts" "$PAR/agent/memory"; cp "$KIT/scripts/weekly-snapshot.sh" "$PAR/agent/scripts/"; ( cd "$PAR" && git init -q . && git config user.email t@t && git config user.name t && echo a > agent/memory/a.md && git add -A && git commit -q -m b && echo b >> agent/memory/a.md )
out="$( cd "$PAR/agent" && bash scripts/weekly-snapshot.sh 2>&1 )"; rc=$?; { [ "$rc" = 1 ] && <<<"$out" grep -q 'not this agent folder'; } && ok "snapshot script: refuses when the git repository is a PARENT folder, not the agent folder" || no "parent repo accepted (rc=$rc)" "$out"
SD="$SB/snap damaged"; SNX="$SD"
sdmake() { rm -rf "$SD"; mkdir -p "$SD/scripts" "$SD/memory" "$SD/wiki"; cp "$KIT/scripts/weekly-snapshot.sh" "$SD/scripts/"
  ( cd "$SD" && git init -q . && git config user.email t@t && git config user.name t && for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do echo "$i" > "wiki/n$i.md"; done && git add wiki && git commit -q -m base && echo new > wiki/new.md ); }
sdfix() { <<<"$1" sed -n "s/^snapshot: .*rebuild it in .*: \(mv .* && git reset\), then run this again\$/\1/p"; }
for kind in garbage; do
  sdmake; before="$(git -C "$SD" rev-parse HEAD)"; X="$SD/.git/index"; n="$(wc -c < "$X" | tr -d ' ')"
  case "$kind" in
    empty) : > "$X" ;;
    garbage) printf 'DIRC\0\0\0\2garbage-garbage-garbage' > "$X" ;;
  esac
  out="$(sn)"; rc=$?; fix="$(sdfix "$out")"
  why='git status failed, so nothing was committed \((fatal|BUG): '; [ "$kind" != half ] || why="git's index file does not match its own checksum"   # half an index can pass git status
  { [ "$rc" = 1 ] && <<<"$out" grep -qE "^snapshot: $why" && [ -n "$fix" ] && ! <<<"$out" grep -q 'nothing to commit' && [ "$(git -C "$SD" rev-parse HEAD)" = "$before" ]; } \
    && ok "snapshot script: a damaged git index ($kind) fails the job, says why and how to repair it" || no "damaged index ($kind) not reported (rc=$rc)" "$out"
  ( cd "$SD" && eval "${fix:-false}" ) >/dev/null 2>&1; out="$(sn)"; rc=$?
  { [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 1 file' && [ "$(git -C "$SD" show HEAD:wiki/new.md)" = new ] && [ "$(git -C "$SD" show HEAD:wiki/n7.md)" = 7 ]; } \
    && ok "snapshot script: the repair it printed ($kind) works and the waiting note is committed" || no "the printed repair did not work ($kind, rc=$rc)" "$out"
done
echo "  jobs: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
