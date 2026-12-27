#!/usr/bin/env bash
# test-jobs.sh -- do the shipped Chronos jobs behave? Runs the real talos-jobs.py against a throwaway HOME.
#
# Reading a job definition is not testing it. This registers the jobs into a fake Chronos config, edits
# them, removes them, and checks that nothing outside that fake HOME was touched and that a user's own
# jobs and prompt edits survive.
#
# If TALOS_TEST_CHRONOS=/path/to/chronos is set, it also asks the REAL Chronos for the exact prompt each job
# would receive (`chronos prompt`) and for what would be due on a faked clock. It never runs `claude`
# and never touches launchd.
#
# Usage: scripts/test-jobs.sh
# Do not litter a Chronos checkout (or this kit) with __pycache__ when the suites run python.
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
# The Chronos that LAUNCHD runs, as Talos reads it: the tick plist names <runtime>/bin/chronos-tick.sh, and the version comes from
# <runtime>/lib/chronoslib.py. (Not from the clone Talos made: that can be newer than what is actually installed.)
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

# 1. the shipped templates are valid Chronos jobs
python3 "$TJ" validate --kit-dir "$KIT" >/dev/null 2>&1 && ok "shipped job templates validate" || no "shipped job templates fail validation" "$(python3 "$TJ" validate --kit-dir "$KIT" 2>&1 | head -3)"

# 2. the validator actually rejects bad jobs (a validator that passes everything proves nothing)
mkbad(){ rm -rf "$SB/bad"; mkdir -p "$SB/bad"; cp -R "$KIT/jobs" "$SB/bad/jobs"; }
mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p)); d[0]["enabled"]=True; json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a job that ships ENABLED" || ok "validator rejects a shipped job that is enabled"
mkbad; printf 'be nice\n' > "$SB/bad/jobs/talos-morning-brief/guard.md"
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a guard.md with no foreground-only rule" || ok "validator rejects a guard.md that does not forbid background work"
mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p)); d[1]["id"]="Bad_ID"; d[2]["time"]="25:99"; json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a bad id / time" || ok "validator rejects a bad id and a bad time"
mkbad; printf 'do the thing in /%s/someone/agent\n{{TALOS_HOME}}\n' Users > "$SB/bad/jobs/talos-state-sweep/prompt.md"
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted an absolute home path in a prompt" || ok "validator rejects an absolute user path in a prompt"

mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p)); d[1]["model"]="gpt-4"; json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a job model that Chronos would reject" || ok "validator rejects a model Chronos 0.2 would refuse"
mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p)); d[1]["model"]="haiku"; json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a shipped job pinned to haiku" || ok "validator rejects a shipped job pinned to haiku (Sonnet is the floor)"
python3 - "$KIT/jobs/jobs.json" <<'PY' && ok "the sweep job pins model sonnet; the brief inherits the default; the index, wiki-check and snapshot jobs are command jobs with no model" || no "shipped model pins are wrong"
import json,sys
by={j["id"]:j for j in json.load(open(sys.argv[1]))}
assert by["talos-state-sweep"].get("model")=="sonnet"
assert all(by[i].get("kind")=="command" and "model" not in by[i] for i in ("talos-memory-index","talos-weekly-wiki-lint","talos-weekly-snapshot"))
assert not by["talos-morning-brief"].get("model")
m=by["talos-memory-index"]
assert m["kind"]=="command" and "model" not in m and m["command"].startswith("bash {{TALOS_HOME}}/scripts/memory/refresh-index.sh")
PY

# 2b. command jobs: the validator holds them to their own rules
mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    if j["id"]=="talos-memory-index": j["command"]="bash /somewhere/else.sh"
json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a command that never names the agent folder" || ok "validator rejects a command job whose command never mentions {{TALOS_HOME}}"
mkbad; mkdir -p "$SB/bad/jobs/talos-memory-index"; echo "never read" > "$SB/bad/jobs/talos-memory-index/prompt.md"
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a command job that ships a prompt.md" || ok "validator rejects a command job that also ships a prompt.md (it would never be read)"
mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    if j["id"]=="talos-memory-index": j["in_session"]=True; j["model"]="sonnet"
json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a command job with in_session and a model" || ok "validator rejects a command job that is in_session or pins a model"

# 3. register: adds all four, disabled, with the agent path filled in, leaves the user's job alone
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
n=$(python3 -c 'import json,sys; print(sum(1 for j in json.load(open(sys.argv[1])) if j["id"].startswith("talos-")))' "$JF")
[ "$n" = 10 ] && ok "register adds the ten Talos jobs" || no "register added $n jobs (want 10)"
python3 - "$JF" "$SB/agent" <<'PY' && ok "talos-memory-index registers as a command job with the agent path in the command and no prompt folder" || no "talos-memory-index not registered as a command job"
import json,sys
j={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-memory-index"]
assert j["kind"]=="command" and j["command"]=="bash %s/scripts/memory/refresh-index.sh" % sys.argv[2], j
assert j["enabled"] is False and "model" not in j
PY
[ ! -e "$JD/talos-memory-index" ] && ok "a command job gets no jobs/<id> folder (nothing for Claude to read)" || no "a prompt folder was created for the command job"
python3 - "$JF" <<'PY' && ok "every registered Talos job is disabled; the user's own job is untouched" || no "enabled flags wrong after register"
import json,sys
d=json.load(open(sys.argv[1])); by={j["id"]:j for j in d}
assert all(not j["enabled"] for j in d if j["id"].startswith("talos-"))
assert by["my-own-job"]["enabled"] is True and by["my-own-job"]["time"]=="09:00"
PY
if grep -rq '{{TALOS_HOME}}' "$JD"; then no "an unrendered {{TALOS_HOME}} remains in a registered prompt"
elif grep -q "$SB/agent" "$JD/talos-morning-brief/prompt.md"; then ok "the agent folder path is rendered into each prompt"
else no "the agent folder path is missing from the registered prompt"; fi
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

# 7. the session hook entry: added once, keeps what was there, removed cleanly, and verify-install still parses it
mkdir -p "$SB/fakechronos/hooks"; printf 'print("{}")\n' > "$SB/fakechronos/hooks/chronos-session-start.py"
cp "$KIT/templates/dot-claude/settings.json" "$SB/agent/.claude/settings.json"
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
c=$(grep -c 'chronos-session-start.py' "$SB/agent/.claude/settings.json")
[ "$c" = 1 ] && ok "hook-add registers the Chronos hook exactly once" || no "Chronos hook registered $c times"
( cd "$SB/agent" && mkdir -p scripts && cp "$KIT/scripts/_check_hook_registration.py" scripts/ && python3 scripts/_check_hook_registration.py | grep '^OK' >/dev/null ) \
  && ok "the Talos hook registration check still passes with the Chronos hook alongside" || no "adding the Chronos hook broke the registration check"
# a hook that names another Chronos (the clone an older install made) is repointed, not called "already registered"
mkdir -p "$SB/oldchronos/hooks"; printf 'print("{}")\n' > "$SB/oldchronos/hooks/chronos-session-start.py"
python3 - "$SB/agent/.claude/settings.json" "$SB/fakechronos" "$SB/oldchronos" <<'PYEOF'
import sys
p, new, old = sys.argv[1:4]
s = open(p).read().replace(new + "/hooks", old + "/hooks")
open(p, "w").write(s)
PYEOF
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" --replace-from "$SB/oldchronos" >/dev/null 2>&1
c=$(grep -c 'chronos-session-start.py' "$SB/agent/.claude/settings.json")
{ [ "$c" = 1 ] && grep -q "$SB/fakechronos/hooks" "$SB/agent/.claude/settings.json" && ! grep -q "$SB/oldchronos" "$SB/agent/.claude/settings.json" && grep -q 'pre-tool-guard.py' "$SB/agent/.claude/settings.json"; } \
  && ok "hook-add repoints a hook that names another Chronos, and keeps the other hooks" || no "the Chronos hook was not repointed (entries: $c)"
# the owner's wrapper around the command survives (only the old path inside it is swapped) ...
python3 - "$SB/agent/.claude/settings.json" "$SB/fakechronos" "$SB/oldchronos" <<'PYEOF'
import json, shlex, sys
p, new, old = sys.argv[1:4]
c = json.load(open(p))
for e in c["hooks"]["SessionStart"]:
    for h in e["hooks"]:
        if "chronos-session-start.py" in h["command"]:
            h["command"] = "nice -n 5 sh -c " + shlex.quote(h["command"].replace(new + "/hooks", old + "/hooks"))
json.dump(c, open(p, "w"), indent=2)
PYEOF
python3 "$TJ" hook-add --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" --replace-from "$SB/oldchronos" >/dev/null 2>&1
{ grep -q 'nice -n 5 sh -c' "$SB/agent/.claude/settings.json" && grep -q "$SB/fakechronos/hooks" "$SB/agent/.claude/settings.json" && ! grep -q "$SB/oldchronos" "$SB/agent/.claude/settings.json"; } \
  && ok "hook-add keeps the owner's wrapper and swaps only the old Chronos path inside it" || no "the owner's wrapper was lost or the path not swapped"
# ... and an owner's own Chronos hook (a path that is neither the new Chronos nor an old Talos one) is never repointed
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
# ... and takes out a hook that names a Talos Chronos
python3 - "$SB/agent/.claude/settings.json" "$SB/fakechronos" <<'PYEOF'
import json, sys
p = sys.argv[1]
c = json.load(open(p))
for e in c["hooks"]["SessionStart"]:
    for h in e["hooks"]:
        if "chronos-session-start.py" in h["command"]:
            h["command"] = "python3 %s/hooks/chronos-session-start.py" % sys.argv[2]
json.dump(c, open(p, "w"), indent=2)
PYEOF
python3 "$TJ" hook-remove --agent-dir "$SB/agent" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
{ ! grep -q 'chronos-session-start.py' "$SB/agent/.claude/settings.json" && grep -q 'pre-tool-guard.py' "$SB/agent/.claude/settings.json" && grep -q 'session-start.py' "$SB/agent/.claude/settings.json"; } \
  && ok "hook-remove takes out only a Talos Chronos hook" || no "hook-remove removed too much or too little"

# ~/.local/share/chronos can be the owner's own checkout: it counts as Talos's only when the recorded Chronos runs from there
HR="$SB/hragent"; mkdir -p "$HR/.claude"; REC="${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-dir"; mkdir -p "$(dirname "$REC")"
RTHOOK="$HOME/.local/share/chronos/hooks/chronos-session-start.py"
onehook(){ printf '{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"python3 %s"}]}]}}\n' "$1" > "$HR/.claude/settings.json"; }
rm -f "$REC"; onehook "$RTHOOK"
_o="$(python3 "$TJ" hook-remove --agent-dir "$HR" 2>&1)"
grep -q "$RTHOOK" "$HR/.claude/settings.json" && ok "hook-remove keeps a ~/.local/share/chronos hook when Talos recorded no Chronos" || no "hook-remove removed the owner's ~/.local/share/chronos hook (no record)"
case "$_o" in *"do not match one Talos added"*) ok "hook-remove says why it left a hook" ;; *) no "hook-remove's words for a hook it left are wrong" "$_o" ;; esac
printf '%s\n' "$SB/fakechronos" > "$REC"; onehook "$RTHOOK"
python3 "$TJ" hook-remove --agent-dir "$HR" >/dev/null 2>&1
grep -q "$RTHOOK" "$HR/.claude/settings.json" && ok "hook-remove keeps a ~/.local/share/chronos hook when the recorded Chronos runs in place" || no "hook-remove removed the owner's ~/.local/share/chronos hook (record elsewhere)"
printf '%s\n' "$HOME/Documents/talos/apps/chronos" > "$REC"; onehook "$RTHOOK"
python3 "$TJ" hook-remove --agent-dir "$HR" >/dev/null 2>&1
! grep -q 'chronos-session-start.py' "$HR/.claude/settings.json" && ok "hook-remove takes out the runtime copy's hook of a recorded Documents checkout" || no "hook-remove left the runtime copy's hook of a recorded Documents checkout"
# a hook exactly as hook-add wrote it (today's form or the older one) is Talos's, with no record left to name its Chronos
rm -f "$REC"; printf '{}\n' > "$HR/.claude/settings.json"
python3 "$TJ" hook-add --agent-dir "$HR" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
python3 "$TJ" hook-remove --agent-dir "$HR" >/dev/null 2>&1
! grep -q 'chronos-session-start.py' "$HR/.claude/settings.json" && ok "hook-remove takes out a hook that hook-add made, with no record" || no "hook-remove left a hook that hook-add made, once the record was gone"
python3 - "$HR/.claude/settings.json" "$SB/fakechronos/hooks/chronos-session-start.py" <<'PYEOF'
import json, sys
cmd = 'f="%s"; [ -f "$f" ] || exit 0; command -v python3 >/dev/null 2>&1 || exit 0; python3 "$f"' % sys.argv[2]
json.dump({"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": cmd}]}]}}, open(sys.argv[1], "w"))
PYEOF
python3 "$TJ" hook-remove --agent-dir "$HR" >/dev/null 2>&1
! grep -q 'chronos-session-start.py' "$HR/.claude/settings.json" && ok "hook-remove takes out the older hook form, with no record" || no "hook-remove left the older hook form"
# ... but the same command with anything added to it is the owner's own edit, and stays
python3 "$TJ" hook-add --agent-dir "$HR" --chronos-dir "$SB/fakechronos" >/dev/null 2>&1
python3 - "$HR/.claude/settings.json" <<'PYEOF'
import json, sys
c = json.load(open(sys.argv[1]))
h = c["hooks"]["SessionStart"][-1]["hooks"][0]
h["command"] += "; echo mine"
json.dump(c, open(sys.argv[1], "w"))
PYEOF
python3 "$TJ" hook-remove --agent-dir "$HR" >/dev/null 2>&1
grep -q 'echo mine' "$HR/.claude/settings.json" && ok "hook-remove keeps an edited hook that names no Talos Chronos" || no "hook-remove removed an edited hook"
rm -f "$REC"

# 8. unregister removes only talos-*, prompts and all
python3 "$TJ" unregister >/dev/null 2>&1
python3 - "$JF" <<'PY' && ok "unregister removes every talos-* job and keeps the user's" || no "unregister left talos jobs or removed others"
import json,sys
ids=[j["id"] for j in json.load(open(sys.argv[1]))]
assert ids==["my-own-job"], ids
PY
{ [ ! -d "$JD/talos-morning-brief" ] && [ -f "$JD/my-own-job/prompt.md" ]; } && ok "unregister deletes the Talos prompt folders only" || no "prompt folders wrong after unregister"

# 8b. an agent folder with a space in its path: the command stays one safe shell command
mkdir -p "$SB/my agent"; rm -f "$HOME/.config/talos/chronos-dir"
python3 "$TJ" register --agent-dir "$SB/my agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" "$SB/my agent" <<'PY' && ok "an agent path with a space is shell-quoted inside the command" || no "agent path with a space not quoted"
import json,sys,shlex
j={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-memory-index"]
assert shlex.split(j["command"])==["bash", sys.argv[2]+"/scripts/memory/refresh-index.sh"], j["command"]
PY
python3 "$TJ" unregister >/dev/null 2>&1
# 8c. old/unknown Chronos: 0.2.0 has no command jobs AND ignores "restricted" (it would run a "restricted" job with permissions
# skipped), so register skips both kinds, loudly. 0.2.1 has command jobs but still no restriction. An UNKNOWN Chronos cannot be
# trusted to honour the restriction either. The version is read from the runtime the launchd plist runs.
cnt(){ python3 -c 'import json,sys; print(sum(1 for j in json.load(open(sys.argv[1])) if j["id"].startswith("talos-")))' "$JF"; }
mkplist "$SB/rt" 0.2.0
out="$(python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"; n=$(cnt)
{ [ "$n" = 0 ] && <<<"$out" grep -q 'SKIPPED talos-memory-index' && <<<"$out" grep -q 'command jobs need 0.2.1' && <<<"$out" grep -q 'SKIPPED talos-morning-brief.*restricted jobs need 0.2.2'; } \
  && ok "on Chronos 0.2.0 the command job and every restricted job are skipped with a message (nothing registers silently unrestricted)" || no "old-Chronos gate wrong (jobs=$n)" "$out"
<<<"$out" grep -q 'apps/chronos' && <<<"$out" grep -q 'reinstall-chronos' && ! <<<"$out" grep -q 'share/talos/chronos fetch' && ok "the message says how to move to the Chronos in the Talos clone (./install.sh, or --reinstall-chronos), never the old clone's fetch" || no "update help missing or names the old clone" "$out"
out="$(python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" --full-access 2>&1)"; n=$(cnt)
{ [ "$n" = 3 ] && python3 - "$JF" <<'PY'
import json,sys
d={j["id"]:j for j in json.load(open(sys.argv[1]))}
assert all(d[i]["restricted"] is False and "allowed_tools" not in d[i] for i in ("talos-morning-brief","talos-state-sweep"))
PY
} && ok "--full-access registers the Claude jobs on an old Chronos, recording restricted:false and no tool list (the explicit opt-out)" || no "--full-access registration wrong (jobs=$n)" "$out"
python3 "$TJ" unregister >/dev/null 2>&1
mkplist "$SB/rt" 0.2.1
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1; n=$(cnt)
[ "$n" = 7 ] && ok "on Chronos 0.2.1 only the seven command jobs register (restricted jobs wait for 0.2.2)" || no "0.2.1 registered $n jobs (want 7)"
python3 "$TJ" unregister >/dev/null 2>&1
mkplist "$SB/rt" 0.2.2
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1; n=$(cnt)
[ "$n" = 10 ] && ok "on Chronos 0.2.2 all ten register" || no "0.2.2 registered $n jobs (want 10)"
mkplist "$SB/rt" 0.2.1
python3 "$TJ" enable talos-state-sweep >/dev/null 2>&1 && no "enable switched on a restricted job under Chronos 0.2.1" || ok "enable refuses a restricted job when Chronos is older than 0.2.2"
python3 "$TJ" access talos-state-sweep --restricted --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1 && no "access --restricted accepted on 0.2.1" || ok "access --restricted refuses on an old Chronos"
python3 "$TJ" unregister >/dev/null 2>&1

# 8b2. a register that fails before jobs.json is written removes the folders it made, and only those (#1630)
mkplist "$SB/rt" 0.2.2
mkdir -p "$JD/talos-state-sweep"; echo "owner's own copy" > "$JD/talos-state-sweep/prompt.md"   # already there before the register
chmod 500 "$HOME/.config/chronos"
if ( : > "$HOME/.config/chronos/.probe" ) 2>/dev/null; then
  rm -f "$HOME/.config/chronos/.probe"; echo "  skip failed-register cleanup check (this user can write a read-only folder)"
else
  python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" --full-access >/dev/null 2>&1 && no "register succeeded although jobs.json could not be written" \
    || { [ ! -e "$JD/talos-morning-brief" ] && [ ! -e "$JD/talos-dream-cycle" ] && ok "a register that fails before jobs.json is written removes the job folders it created" || no "failed register left orphan job folders: $(ls "$JD" | tr '\n' ' ')"; }
  [ "$(cat "$JD/talos-state-sweep/prompt.md" 2>/dev/null)" = "owner's own copy" ] && ok "a failed register leaves a job folder that already existed untouched" || no "a failed register removed or changed a pre-existing job folder"
fi
chmod 700 "$HOME/.config/chronos"
rm -rf "$JD/talos-state-sweep"
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" --full-access >/dev/null 2>&1; n=$(cnt)
[ "$n" = 10 ] && ok "after a failed register the next one adds all three Claude jobs" || no "retry after a failed register added $n jobs (want 10)"
python3 "$TJ" unregister >/dev/null 2>&1
# an interrupt that lands AFTER jobs.json was written must keep the folders the new jobs.json names
python3 - "$TJ" "$SB/agent" "$KIT" "$JF" "$JD" <<'PY' && ok "an interrupt after jobs.json is written keeps the job folders that file names" || no "an interrupt after the write removed folders the new jobs.json references"
import importlib.machinery, importlib.util, json, os, sys
tj, agent, kit, jf, jd = sys.argv[1:6]
loader = importlib.machinery.SourceFileLoader("talos_jobs_under_test", tj)
spec = importlib.util.spec_from_loader(loader.name, loader); m = importlib.util.module_from_spec(spec); loader.exec_module(m)
real = m.write_jobs
def write_then_interrupt(path, jobs):
    real(path, jobs)
    raise KeyboardInterrupt
m.write_jobs = write_then_interrupt
try:
    m.main(["register", "--agent-dir", agent, "--kit-dir", kit, "--full-access"])
except KeyboardInterrupt:
    pass
ids = {j["id"] for j in json.load(open(jf))}
assert "talos-morning-brief" in ids and os.path.isdir(os.path.join(jd, "talos-morning-brief")), "folder gone"
PY
python3 "$TJ" unregister >/dev/null 2>&1
# the same interrupt, but the reread of jobs.json in the cleanup fails too: nothing it made may be removed
python3 - "$TJ" "$SB/agent" "$KIT" "$JD" <<'PY' && ok "if jobs.json cannot be reread after an interrupted write, every folder this run made is kept" || no "an unreadable jobs.json after the write made the cleanup remove registered folders"
import importlib.machinery, importlib.util, os, sys
tj, agent, kit, jd = sys.argv[1:5]
loader = importlib.machinery.SourceFileLoader("talos_jobs_under_test2", tj)
spec = importlib.util.spec_from_loader(loader.name, loader); m = importlib.util.module_from_spec(spec); loader.exec_module(m)
real_write, real_read, calls = m.write_jobs, m.read_jobs, []
def write_then_interrupt(path, jobs):
    real_write(path, jobs)
    raise KeyboardInterrupt
def read_once(path):
    calls.append(1)
    if len(calls) > 1:
        raise SystemExit(1)
    return real_read(path)
m.write_jobs, m.read_jobs = write_then_interrupt, read_once
try:
    m.main(["register", "--agent-dir", agent, "--kit-dir", kit, "--full-access"])
except KeyboardInterrupt:
    pass
assert os.path.isdir(os.path.join(jd, "talos-morning-brief")) and os.path.isdir(os.path.join(jd, "talos-dream-cycle")), "folder gone"
PY
python3 "$TJ" unregister >/dev/null 2>&1

# 8c2. THE REVIEW'S CASE: the clone Talos made is 0.2.2 (chronos-dir says so) but launchd still runs an older copy
mkdir -p "$HOME/.config/talos" "$SB/clone022/lib"; printf 'VERSION = "0.2.2"\n' > "$SB/clone022/lib/chronoslib.py"; printf '%s\n' "$SB/clone022" > "$HOME/.config/talos/chronos-dir"
mkplist "$SB/rt" 0.2.1
out="$(python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"; n=$(cnt)
{ [ "$n" = 7 ] && <<<"$out" grep -q 'SKIPPED talos-state-sweep' && <<<"$out" grep -q "$SB/rt"; } && ok "a pinned 0.2.2 CLONE does not fool Talos: the version comes from the runtime launchd runs (0.2.1), so restricted jobs are skipped and the message names that runtime" || no "Talos trusted the clone's version" "$out"
python3 "$TJ" unregister >/dev/null 2>&1
# unknown: no plist at all, an unreadable runtime, a plist that names no tick script, a runtime with no VERSION
UNIT="$CHRONOS_SYSTEMD_DIR/chronos-tick.service"
for case in noplist noruntime badplist noversion; do
  rm -f "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist" "$UNIT"
  case "$case" in
    noplist) ;;
    noruntime) python3 - "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist" "$SB/does-not-exist" <<'PY'
import plistlib,sys
plistlib.dump({"ProgramArguments":["/bin/bash",sys.argv[2]+"/bin/chronos-tick.sh"]},open(sys.argv[1],"wb"))
PY
      printf '[Service]\nExecStart=/bin/bash "%s/bin/chronos-tick.sh"\n' "$SB/does-not-exist" > "$UNIT"
      ;;
    badplist) printf 'not a plist' > "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist"; printf 'not a unit\n' > "$UNIT" ;;
    noversion) mkplist "$SB/rt" ""; printf '# no version here\n' > "$SB/rt/lib/chronoslib.py" ;;
  esac
  out="$(python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"; n=$(cnt)
  { [ "$n" = 7 ] && <<<"$out" grep -q 'SKIPPED talos-morning-brief' && <<<"$out" grep -q 'cannot tell which Chronos'; } && ok "unknown Chronos version ($case): restricted jobs are refused, not assumed fine" || no "unknown version ($case) accepted (jobs=$n)" "$out"
  python3 "$TJ" unregister >/dev/null 2>&1
done
rm -f "$HOME/.config/talos/chronos-dir"
mkplist "$SB/rt" 0.2.2
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
rm -f "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist" "$UNIT"
python3 "$TJ" enable talos-state-sweep >/dev/null 2>&1 && no "enable accepted a restricted job with an unknown Chronos" || ok "enable refuses a restricted job when the Chronos version cannot be determined"
python3 "$TJ" harden --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1; [ $? -ne 0 ] && ok "harden refuses when the Chronos version cannot be determined" || no "harden ran with an unknown Chronos"
python3 "$TJ" unregister >/dev/null 2>&1
mkplist "$SB/rt" 0.2.2

# 8c2. off a Mac (only Chronos's systemd timer runs the tick): a restricted job is refused whatever the version, as the bridge
# refuses it there; --full-access registers; the unit's LAST ExecStart names the runtime, a path with a space included
rm -f "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist"
out="$(python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"; n=$(cnt)
{ <<<"$out" grep -q "don't run on this computer yet" && ! <<<"$out" grep -q 'cannot tell which Chronos'; } && ok "systemd tick only: restricted jobs are refused off a Mac, in words, whatever the version" || no "restricted jobs accepted off a Mac (jobs=$n)" "$out"
python3 "$TJ" unregister >/dev/null 2>&1
out="$(python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" --full-access 2>&1)"; n=$(cnt)
[ "$n" -gt 5 ] && ok "systemd tick only: --full-access registers the Claude jobs too ($n)" || no "--full-access off a Mac registered $n" "$out"
python3 "$TJ" unregister >/dev/null 2>&1
mkdir -p "$SB/r t/lib" "$SB/old/lib"; printf 'VERSION = "0.5.1"\n' > "$SB/r t/lib/chronoslib.py"; printf 'VERSION = "0.1.0"\n' > "$SB/old/lib/chronoslib.py"
printf '[Service]\nExecStart=/bin/bash "%s/bin/chronos-tick.sh"\nExecStart=/bin/bash "%s/bin/chronos-tick.sh"\n' "$SB/old" "$SB/r t" > "$UNIT"
v="$(cd "$(dirname "$TJ")" && python3 -c 'import importlib.util,sys; s=importlib.util.spec_from_file_location("tj", sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.installed_chronos()[0])' "$TJ")"
[ "$v" = "(0, 5, 1)" ] && ok "the last ExecStart wins, and a runtime path with a space is read" || no "ExecStart parsing gave $v"
mkplist "$SB/rt" 0.2.2

# 8c2. weekly-wiki-check.sh, the command the wiki-lint job runs (no Claude): clean on a tidy wiki, says what needs attention
# on a broken one, changes nothing, and fails only for a folder that is no agent
W="$SB/wcheck"; mkdir -p "$W/scripts" "$W/wiki" "$W/memory"
cp "$KIT/scripts/weekly-wiki-check.sh" "$KIT/scripts/wiki-lint.py" "$KIT/scripts/_agent_root.py" "$KIT/scripts/_notepriv.py" "$W/scripts/"
mkdir -p "$W/hooks"; cp "$KIT/hooks/_talos_noteprivacy.py" "$W/hooks/"          # the privacy rule the report asks (no rule beside it: it names nothing)
# a new agent's wiki, written here: $KIT/wiki is the kit's starter only in the kit repo; in an agent folder (where the
# install gate runs this suite) it holds the owner's own notes, and this check must not depend on them
printf '# Index\n\n## Start here\n*(empty on purpose)*\n' > "$W/wiki/_index.md"
printf '# Wiki\n\nNotes go here.\n' > "$W/wiki/README.md"
: > "$W/.talos-version"
out="$(CLAUDE_PROJECT_DIR="$W" bash "$W/scripts/weekly-wiki-check.sh" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" head -1 | grep -q '^clean: nothing has been written to the wiki yet'; } && ok "weekly-wiki-check.sh on a new agent's wiki (no notes yet) says clean first, exit 0" || no "wiki check on a clean wiki wrong (rc=$rc)" "$out"
printf -- '---\ntitle: A\ntype: note\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\nSee [[nowhere-at-all]] and [[nor-here]].\n' > "$W/wiki/a.md"
before="$(find "$W" -type f -exec sha256sum {} + 2>/dev/null || find "$W" -type f -exec shasum -a 256 {} +)"
out="$(CLAUDE_PROJECT_DIR="$W" bash "$W/scripts/weekly-wiki-check.sh" 2>&1)"; rc=$?
after="$(find "$W" -type f -exec sha256sum {} + 2>/dev/null || find "$W" -type f -exec shasum -a 256 {} +)"
{ [ "$rc" = 0 ] && <<<"$out" head -1 | grep -q '^needs attention: the wiki lint found problems' && <<<"$out" grep -q 'nowhere-at-all' && [ "$before" = "$after" ]; } \
  && ok "a broken link: the first line says what needs attention, the lint output names it, and no file changed" || no "wiki check on a broken wiki wrong (rc=$rc)" "$out"
# the count of uncommitted lines: right on a good repository, and never "0" when git could not read a damaged one
( cd "$W" && git init -q . ); out="$(CLAUDE_PROJECT_DIR="$W" bash "$W/scripts/weekly-wiki-check.sh" 2>&1)"
<<<"$out" head -1 | grep -q '; 1 uncommitted lines$' && ok "weekly-wiki-check.sh counts the uncommitted lines" || no "uncommitted count wrong" "$out"
: > "$W/.git/index"; out="$(CLAUDE_PROJECT_DIR="$W" bash "$W/scripts/weekly-wiki-check.sh" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" head -1 | grep -q 'uncommitted changes unknown: git status failed' && ! <<<"$out" grep -q '0 uncommitted lines'; } && ok "weekly-wiki-check.sh with a damaged git index says the count is unknown, not 0" || no "damaged index counted as 0 (rc=$rc)" "$out"
# a git that crashes on the entry of a file outside the folders asked about leaves its index.lock behind, which would stop the snapshot: this report takes no lock
( cd "$W" && rm -f .git/index && echo x > 0.md && git add 0.md wiki && printf '\0\0\0\0' | dd of=.git/index bs=1 seek=36 conv=notrunc 2>/dev/null ); out="$(CLAUDE_PROJECT_DIR="$W" bash "$W/scripts/weekly-wiki-check.sh" 2>&1)"
[ ! -e "$W/.git/index.lock" ] && ok "weekly-wiki-check.sh leaves no index.lock when git crashes on the index" || no "wiki check left an index.lock" "$out"
rm -f "$W/0.md" "$W/.git/index.lock"
: > "$W/.git/HEAD"; out="$(CLAUDE_PROJECT_DIR="$W" bash "$W/scripts/weekly-wiki-check.sh" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" head -1 | grep -q 'uncommitted changes unknown: git cannot read' && ! <<<"$out" grep -q 'not a git repository'; } && ok "weekly-wiki-check.sh with a damaged repository says the count is unknown, not that there is no repository" || no "damaged repository read as none (rc=$rc)" "$out"
rm -rf "$W/.git"
rm -rf "$W/wiki"
out="$(CLAUDE_PROJECT_DIR="$W" bash "$W/scripts/weekly-wiki-check.sh" 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'not a Talos agent folder'; } && ok "a folder with no wiki/ is refused with exit 1 (the job fails and notifies)" || no "wiki check on a non-agent folder wrong (rc=$rc)" "$out"

# 8d. refresh-index.sh, the command the job runs: a clear failure without the venv, the indexer (quietly) with it
mkdir -p "$SB/agent/scripts/memory"; cp "$KIT/scripts/memory/refresh-index.sh" "$SB/agent/scripts/memory/"
export XDG_DATA_HOME="$SB/data"
out="$(bash "$SB/agent/scripts/memory/refresh-index.sh" 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'memory search is not installed (bash .*scripts/memory/setup.sh)'; } && ok "refresh-index.sh without the venv exits 1 and says how to install it (the job then fails and notifies)" || no "refresh-index.sh without a venv wrong (rc=$rc)" "$out"
mkdir -p "$XDG_DATA_HOME/talos/venv/bin"; printf '#!/bin/bash\necho "FAKE-PY $*" >> "%s/index.calls"\necho "indexed 0 files"\n' "$SB" > "$XDG_DATA_HOME/talos/venv/bin/python"; chmod +x "$XDG_DATA_HOME/talos/venv/bin/python"
out="$(bash "$SB/agent/scripts/memory/refresh-index.sh" 2>&1)"; rc=$?
[ "$rc" = 1 ] && ok "a venv without the memory-search marker (a voice-only venv) is not mistaken for an install" || no "voice-only venv accepted (rc=$rc)"
: > "$XDG_DATA_HOME/talos/venv/.talos-memory-ok"
out="$(bash "$SB/agent/scripts/memory/refresh-index.sh" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && grep -q "FAKE-PY $SB/agent/scripts/memory/mem_index.py --quiet" "$SB/index.calls"; } && ok "refresh-index.sh runs mem_index.py --quiet with the shared venv's python and passes its exit code through" || no "refresh-index.sh did not run the indexer (rc=$rc)" "$out"
# with the reranker model downloaded, the job also times one rerank (no --force) and still passes the indexer's exit code through
: > "$SB/index.calls"; mkdir -p "$SB/model/onnx"; : > "$SB/model/tokenizer.json"; : > "$SB/model/onnx/model_int8.onnx"
out="$(TALOS_RERANK_MODEL_DIR="$SB/model" bash "$SB/agent/scripts/memory/refresh-index.sh" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && grep -q "FAKE-PY $SB/agent/scripts/memory/mem_rerank.py --probe $SB/agent\$" "$SB/index.calls" && ! grep -q -- '--force' "$SB/index.calls"; } && ok "refresh-index.sh with the reranker model downloaded runs the probe after the indexer, without --force" || no "refresh-index.sh did not run the probe (rc=$rc)" "$(cat "$SB/index.calls")"
# an indexer that fails: the probe does not run, its error is the last line, and the exit code is non-zero
: > "$SB/index.calls"; cp "$XDG_DATA_HOME/talos/venv/bin/python" "$SB/good-python"
printf '#!/bin/bash\necho "FAKE-PY $*" >> "%s/index.calls"\ncase "$*" in *mem_index.py*) echo "indexer error: boom"; exit 1 ;; esac\n' "$SB" > "$XDG_DATA_HOME/talos/venv/bin/python"
out="$(TALOS_RERANK_MODEL_DIR="$SB/model" bash "$SB/agent/scripts/memory/refresh-index.sh" 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && ! grep -q 'mem_rerank.py' "$SB/index.calls" && [ "$(printf '%s\n' "$out" | tail -1)" = "indexer error: boom" ]; } && ok "refresh-index.sh with a failing indexer: no probe, the indexer's error is the last line, exit non-zero" || no "failing indexer wrong (rc=$rc)" "$out"
cp "$SB/good-python" "$XDG_DATA_HOME/talos/venv/bin/python"
: > "$SB/index.calls"
out="$(TALOS_RERANK_MODEL_DIR="$SB/nomodel" bash "$SB/agent/scripts/memory/refresh-index.sh" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && ! grep -q 'mem_rerank.py' "$SB/index.calls"; } && ok "refresh-index.sh without the reranker model does not run the probe" || no "probe ran without a model (rc=$rc)"
# only the job downloads: without it (the morning brief, the weekly check) a model still to come, or one never checked, is left alone
RD="$XDG_DATA_HOME/talos/models/bge-reranker-v2-m3-int8"; mkdir -p "$RD/onnx"; echo x > "$RD/onnx/model_int8.onnx"
printf '#!/bin/bash\necho "$*" >> "%s/fetch.calls"\n' "$SB" > "$SB/agent/scripts/memory/fetch-reranker.sh"
bash "$SB/agent/scripts/memory/refresh-index.sh" >/dev/null 2>&1; CHRONOS_JOB=talos-weekly-wiki-lint bash "$SB/agent/scripts/memory/refresh-index.sh" >/dev/null 2>&1
n="$(cat "$SB/fetch.calls" 2>/dev/null)"
if /usr/bin/pmset -g batt 2>/dev/null | grep -q "'Battery Power'"; then want=""; else want="--if-enough-memory --max-secs 1500"; fi
CHRONOS_JOB=talos-memory-index bash "$SB/agent/scripts/memory/refresh-index.sh" >/dev/null 2>&1
{ [ -z "$n" ] && [ "$(cat "$SB/fetch.calls" 2>/dev/null)" = "$want" ]; } && ok "refresh-index.sh downloads only in its own job, never for the brief or the weekly check" || no "refresh-index.sh downloads wrong" "$n / $(cat "$SB/fetch.calls" 2>/dev/null)"
rm -rf "$RD" "$SB/agent/scripts/memory/fetch-reranker.sh"
unset XDG_DATA_HOME

# 8e. RESTRICTED BY DEFAULT (1.1.2-cli): the shipped Claude jobs carry a tool list, rendered for this agent folder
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
list="$(python3 "$TJ" list 2>&1)"
{ [ "$(printf '%s' "$list" | grep -c RESTRICTED)" = 3 ] && printf '%s' "$list" | grep 'talos-memory-index' | grep -q command && printf '%s' "$list" | grep 'talos-weekly-wiki-lint' | grep -q command && printf '%s' "$list" | grep 'talos-weekly-snapshot' | grep -q command; } && ok "list shows RESTRICTED for the three Claude jobs and command for the index, wiki-check, snapshot and watch jobs" || no "list does not show access" "$list"
# the chosen tool lists must be accepted by Chronos's own validator when a Chronos is around (real check below, section 9)
# a restricted tool list must cover every command each prompt tells the job to run (validate checks it; prove the check bites)
mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    if j["id"]=="talos-state-sweep": j["allowed_tools"]=[t for t in j["allowed_tools"] if not t.startswith("Bash(bash ") or "talos-py.sh" not in t]
json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a prompt whose command no rule allows" || ok "validator rejects a prompt that runs a command no tool rule allows (that job would fail at 7am)"
for mutate in 'j["allowed_tools"].append("Read")' 'j["allowed_tools"].append("Grep(//etc/**)")' 'j["allowed_tools"].append("Bash")' 'j["allowed_tools"].append("WebFetch")' 'j["allowed_tools"].append("mcp__x__send_message")' 'j["allowed_tools"].append("Bash(python3 {{TALOS_HOME}}/scripts/state-sweep.py:*)")' 'j["allowed_tools"].append("Edit(//etc/**)")' 'j.pop("restricted")' 'j.pop("allowed_tools")'; do
  mkbad; python3 - "$SB/bad/jobs/jobs.json" "$mutate" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    if j["id"]=="talos-morning-brief": exec(sys.argv[2])
json.dump(d,open(p,"w"))
PY
  python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a shipped job with: $mutate" || ok "validator rejects a shipped job with: $mutate"
done
mkbad; python3 - "$SB/bad/jobs/jobs.json" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    if j["id"]=="talos-state-sweep": j["restricted"]=True; j["in_session"]=True
json.dump(d,open(p,"w"))
PY
python3 "$TJ" validate --kit-dir "$SB/bad" >/dev/null 2>&1 && no "validator accepted a restricted job that is in_session" || ok "validator rejects a restricted job that is also in_session (a live session cannot be narrowed)"
if grep -rEq '`(bash|python3) scripts/' "$KIT/jobs"; then no "a shipped prompt runs a script by a relative path"; else ok "no shipped prompt runs a script by a relative path (restricted rules match the full path)"; fi
if grep -rq 'cd there first\|`cd ' "$KIT/jobs"/*/prompt.md; then no "a restricted prompt tells the job to cd (a cd is not on its tool list)"; else ok "no shipped prompt tells the job to cd"; fi

# 8f. the opt-out and the way back
python3 "$TJ" access talos-state-sweep --full --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" <<'PY' && ok "access --full records restricted:false and drops the tool list (documented opt-out)" || no "access --full wrong"
import json,sys
j={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-state-sweep"]
assert j["restricted"] is False and "allowed_tools" not in j
PY
python3 "$TJ" list | grep talos-state-sweep | grep -q 'FULL ACCESS' && ok "list says FULL ACCESS for an opted-out job" || no "list does not flag FULL ACCESS"
python3 "$TJ" access talos-state-sweep --restricted --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" "$SB/agent" <<'PY' && ok "access --restricted puts the shipped tool list back" || no "access --restricted wrong"
import json,sys
j={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-state-sweep"]
assert j["restricted"] is True and "Bash(bash %s/scripts/talos-py.sh %s/scripts/state-sweep.py)" % (sys.argv[2], sys.argv[2]) in j["allowed_tools"]
PY
python3 "$TJ" access talos-memory-index --full --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1 && no "access changed a command job" || ok "access refuses a command job (it has no tools to restrict)"
python3 "$TJ" access talos-state-sweep --agent-dir "$SB/agent" >/dev/null 2>&1 && no "access ran with neither --restricted nor --full" || ok "access needs exactly one of --restricted / --full"

# 8g. allow: exact read-only MCP tools only
python3 "$TJ" allow talos-morning-brief mcp__mail__search_threads mcp__calendar__list_events >/dev/null 2>&1
python3 - "$JF" <<'PY' && ok "allow adds exact MCP tools and the ToolSearch loader they need" || no "allow wrong"
import json,sys
t={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-morning-brief"]["allowed_tools"]
assert "mcp__mail__search_threads" in t and "mcp__calendar__list_events" in t and "ToolSearch" in t, t
PY
for bad in mcp__mail__send_message mcp__drive__trash_file mcp__slack__slack_add_reaction 'mcp__mail__*' mcp__mail Bash 'Bash(rm:*)' WebFetch; do
  python3 "$TJ" allow talos-morning-brief "$bad" >/dev/null 2>&1 && no "allow accepted $bad" || ok "allow refuses $bad"
done
python3 "$TJ" allow talos-morning-brief mcp__mail__send_message --allow-write-tools >/dev/null 2>&1 && ok "allow --allow-write-tools overrides the read-only check (explicit)" || no "override flag did not work"
python3 "$TJ" allow talos-morning-brief mcp__mail__send_message --remove >/dev/null 2>&1; python3 "$TJ" allow talos-morning-brief mcp__calendar__list_events --remove >/dev/null 2>&1
python3 -c 'import json,sys; t={x["id"]:x for x in json.load(open(sys.argv[1]))}["talos-morning-brief"]["allowed_tools"]; sys.exit(0 if "mcp__calendar__list_events" not in t and "mcp__mail__send_message" not in t else 1)' "$JF" && ok "allow --remove takes a tool back out" || no "remove did not work"
python3 "$TJ" access talos-state-sweep --full --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 "$TJ" allow talos-state-sweep mcp__a__b >/dev/null 2>&1 && no "allow extended a full-access job" || ok "allow refuses a job that has no restriction to extend"
python3 "$TJ" unregister >/dev/null 2>&1

# 8h. harden: jobs registered by Talos 1.1.1 become restricted; an untouched prompt is replaced, an edited one is kept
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
  grep -q 'RESTRICTED' "$JD/talos-state-sweep/prompt.md" && ok "harden replaces a 1.1.1 prompt the user never edited" || no "harden did not update an untouched prompt"
  { grep -q 'MY OWN EDIT' "$JD/talos-state-sweep/prompt.md" && <<<"$out" grep -q 'prompt.md KEPT'; } && ok "harden keeps a prompt the user edited, and says so" || no "harden overwrote or hid an edited prompt" "$out"
  python3 - "$JF" "$TJ" <<'PY' && ok "harden switches in_session OFF on a job that had it (restricted + in_session is invalid: Chronos would skip it and the UI would refuse to save it) and every hardened job validates" || no "harden left restricted + in_session, or an invalid job" "$out"
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("tj", sys.argv[2]); tj = importlib.util.module_from_spec(spec); spec.loader.exec_module(tj)
d = json.load(open(sys.argv[1])); by = {x["id"]: x for x in d}
assert by["talos-state-sweep"]["restricted"] is True and by["talos-state-sweep"]["in_session"] is False, by["talos-state-sweep"]
bad = [(x["id"], tj.check_job(x)) for x in d if x["id"].startswith("talos-") and tj.check_job(x)]
assert not bad, bad
PY
  <<<"$out" grep -q 'in_session switched OFF' && ok "harden says it switched in_session off" || no "harden did not say it changed in_session" "$out"
  out2="$(python3 "$TJ" harden --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"; <<<"$out2" grep -q 'nothing to harden' && ok "harden is idempotent" || no "harden ran twice" "$out2"
  python3 "$TJ" unregister >/dev/null 2>&1
} || echo "  skip harden test (needs the kit's git history for the 1.1.1 files)"

# 8i. weekly-snapshot.sh: the whole snapshot job is exactly this script (the restricted job may run nothing else)
SN="$SB/snap"; rm -rf "$SN"; mkdir -p "$SN/scripts" "$SN/memory" "$SN/wiki" "$SN/.learnings"; cp "$KIT/scripts/weekly-snapshot.sh" "$SN/scripts/"
sn() { ( cd "$SN" && bash scripts/weekly-snapshot.sh 2>&1 ); }
out="$(sn)"; rc=$?; { [ "$rc" = 0 ] && <<<"$out" grep -q 'not a git repository'; } && ok "snapshot script: outside a git repository it says so, exits 0 and never runs git init" || no "snapshot without a repo wrong (rc=$rc)" "$out"
[ ! -d "$SN/.git" ] && ok "snapshot script: it did not create a repository" || no "snapshot ran git init"
( cd "$SN" && git init -q . && git config user.email t@t && git config user.name t && echo base > memory/a.md && echo other > other.txt && git add -A && git commit -q -m base )
out="$(sn)"; { [ $? = 0 ] && <<<"$out" grep -q 'nothing to commit'; } && ok "snapshot script: a clean tree is reported as nothing to commit" || no "clean tree wrong" "$out"
echo more >> "$SN/memory/a.md"; echo note > "$SN/wiki/n.md"; echo l > "$SN/.learnings/l.md"; echo "UNRELATED" > "$SN/other.txt"; ( cd "$SN" && git add other.txt )
out="$(sn)"; rc=$?
c="$(git -C "$SN" show --stat --format=%s HEAD | head -1)"
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 3 file' && <<<"$c" grep -q '^weekly snapshot 20'; } && ok "snapshot script: one local commit of memory, wiki and .learnings, titled 'weekly snapshot <date>'" || no "snapshot commit wrong (rc=$rc)" "$out"
git -C "$SN" show --name-only --format= HEAD | grep -q other.txt && no "snapshot swept in a file that was staged outside the three folders" || ok "snapshot script: something else already staged in the repo is NOT swept into the commit"
echo "SECRET=1" > "$SN/memory/.env"; echo x >> "$SN/memory/a.md"; before="$(git -C "$SN" rev-parse HEAD)"
out="$(sn)"; rc=$?; { [ "$rc" = 1 ] && <<<"$out" grep -q 'REFUSED' && [ "$(git -C "$SN" rev-parse HEAD)" = "$before" ] && ! git -C "$SN" diff --cached --name-only | grep -q '^memory/'; } && ok "snapshot script: a .env among the changes is refused BEFORE anything is staged or committed" || no ".env not refused (rc=$rc)" "$out"
rm -f "$SN/memory/.env"
for odd in "my notes" "caf\xc3\xa9" "tab	dir"; do
  d="$(printf "$odd")"; mkdir -p "$SN/memory/$d"; echo "SECRET=1" > "$SN/memory/$d/.env"; echo x >> "$SN/memory/a.md"; before="$(git -C "$SN" rev-parse HEAD)"
  out="$(sn)"; rc=$?
  { [ "$rc" = 1 ] && <<<"$out" grep -q 'REFUSED' && [ "$(git -C "$SN" rev-parse HEAD)" = "$before" ] && ! git -C "$SN" diff --cached --name-only | grep -q '^memory/'; } \
    && ok "snapshot script: a .env in a folder whose name has a space, a non-ASCII letter or a tab ('$odd') is refused (git quotes those names; -z does not)" || no ".env in an oddly named folder slipped through ($odd, rc=$rc)" "$out"
  rm -rf "$SN/memory/$d"
done
mkdir -p "$SN/memory/personal"; echo p > "$SN/memory/personal/p.md"; out="$(sn)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'personal/p.md'; } && ok "snapshot script: anything under a personal/ folder is refused too" || no "personal/ not refused (rc=$rc)" "$out"
rm -rf "$SN/memory/personal"
# the .env.example exemption belongs to the .env pattern only: it must not let a personal/ path through
mkdir -p "$SN/memory/personal"; echo x > "$SN/memory/personal/x.env.example"; before="$(git -C "$SN" rev-parse HEAD)"; out="$(sn)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'personal/x.env.example' && [ "$(git -C "$SN" rev-parse HEAD)" = "$before" ]; } && ok "snapshot script: memory/personal/x.env.example is still refused (the .env.example exemption does not apply to personal/)" || no "personal/x.env.example was not refused (rc=$rc)" "$out"
rm -rf "$SN/memory/personal"; echo y > "$SN/memory/ok.env.example"
out="$(sn)"; rc=$?; { [ "$rc" = 0 ] && <<<"$out" grep -q 'committed'; } && ok "snapshot script: a plain .env.example outside personal/ is allowed" || no ".env.example wrongly refused (rc=$rc)" "$out"
# an existing-but-EMPTY folder next to a changed one must not break the snapshot ("pathspec did not match")
SE="$SB/snap-empty"; rm -rf "$SE"; mkdir -p "$SE/scripts" "$SE/memory" "$SE/wiki" "$SE/.learnings"; cp "$KIT/scripts/weekly-snapshot.sh" "$SE/scripts/"
( cd "$SE" && git init -q . && git config user.email t@t && git config user.name t && echo base > memory/a.md && git add -A && git commit -q -m base && echo z >> memory/a.md )
sn() { ( cd "${SNX:-$SN}" && bash scripts/weekly-snapshot.sh 2>&1 ); }
SNX="$SE"; out="$(sn)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 1 file'; } && ok "snapshot script: empty wiki/ and .learnings/ next to a changed memory/ do not break it" || no "empty folders broke the snapshot (rc=$rc)" "$out"
out="$(sn)"; { [ $? = 0 ] && <<<"$out" grep -q 'nothing to commit'; } && ok "snapshot script: with only empty folders left it reports nothing to commit" || no "empty-only case wrong" "$out"
# a parent repository must not be committed into: the repository has to BE the agent folder
PAR="$SB/par"; rm -rf "$PAR"; mkdir -p "$PAR/agent/scripts" "$PAR/agent/memory"; cp "$KIT/scripts/weekly-snapshot.sh" "$PAR/agent/scripts/"; ( cd "$PAR" && git init -q . && git config user.email t@t && git config user.name t && echo a > agent/memory/a.md && git add -A && git commit -q -m b && echo b >> agent/memory/a.md )
out="$( cd "$PAR/agent" && bash scripts/weekly-snapshot.sh 2>&1 )"; rc=$?; { [ "$rc" = 1 ] && <<<"$out" grep -q 'not this agent folder'; } && ok "snapshot script: refuses when the git repository is a PARENT folder, not the agent folder" || no "parent repo accepted (rc=$rc)" "$out"
# a git status that fails is not "no changes": a damaged index (a power cut) must fail the job with git's reason, or new notes stop being committed unseen.
# Every kind gets the repair steps, whatever git's own wording is, and those steps, run exactly as printed, must work and lose no note.
SD="$SB/snap damaged"; SNX="$SD"
sdmake() { rm -rf "$SD"; mkdir -p "$SD/scripts" "$SD/memory" "$SD/wiki"; cp "$KIT/scripts/weekly-snapshot.sh" "$SD/scripts/"
  ( cd "$SD" && git init -q . && git config user.email t@t && git config user.name t && for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do echo "$i" > "wiki/n$i.md"; done && git add wiki && git commit -q -m base && echo new > wiki/new.md ); }
sdfix() { <<<"$1" sed -n "s/^snapshot: .*rebuild it in .*: \(mv .* && git reset\), then run this again\$/\1/p"; }
for kind in empty garbage zero zerohead zerotail version mode half; do
  sdmake; before="$(git -C "$SD" rev-parse HEAD)"; X="$SD/.git/index"; n="$(wc -c < "$X" | tr -d ' ')"
  case "$kind" in
    empty) : > "$X" ;;
    garbage) printf 'DIRC\0\0\0\2garbage-garbage-garbage' > "$X" ;;
    zero) head -c "$n" /dev/zero > "$X" ;;
    zerohead) dd if=/dev/zero of="$X" bs=1 count=64 conv=notrunc 2>/dev/null ;;
    zerotail) dd if=/dev/zero of="$X" bs=1 seek=$((n / 2)) count=$((n - n / 2)) conv=notrunc 2>/dev/null ;;
    version) printf '\0\0\0\11' | dd of="$X" bs=1 seek=4 conv=notrunc 2>/dev/null ;;
    mode) printf '\0\0\0\0' | dd of="$X" bs=1 seek=36 conv=notrunc 2>/dev/null ;;   # the first entry's file mode: git crashes on it, and must not leave an index.lock that blocks the repair
    half) head -c $((n / 2)) "$X" > "$SD/x" && mv "$SD/x" "$X" ;;
  esac
  out="$(sn)"; rc=$?; fix="$(sdfix "$out")"
  why='git status failed, so nothing was committed \((fatal|BUG): '; [ "$kind" != half ] || why="git's index file does not match its own checksum"   # half an index can pass git status
  { [ "$rc" = 1 ] && <<<"$out" grep -qE "^snapshot: $why" && [ -n "$fix" ] && ! <<<"$out" grep -q 'nothing to commit' && [ "$(git -C "$SD" rev-parse HEAD)" = "$before" ]; } \
    && ok "snapshot script: a damaged git index ($kind) fails the job, says why and how to repair it" || no "damaged index ($kind) not reported (rc=$rc)" "$out"
  ( cd "$SD" && eval "${fix:-false}" ) >/dev/null 2>&1; out="$(sn)"; rc=$?
  { [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 1 file' && [ "$(git -C "$SD" show HEAD:wiki/new.md)" = new ] && [ "$(git -C "$SD" show HEAD:wiki/n7.md)" = 7 ]; } \
    && ok "snapshot script: the repair it printed ($kind) works and the waiting note is committed" || no "the printed repair did not work ($kind, rc=$rc)" "$out"
done
# the index of a real agent folder also holds .claude/ and CLAUDE.md, which the snapshot does not ask about: damage there passes a git status of the
# notes and then crashes git add, which leaves an index.lock that stops the repair. Whoever left a lock, the printed steps must work as printed.
mkdir -p "$SB/snap-nopy"; printf '#!/bin/bash\nexit 127\n' > "$SB/snap-nopy/python3"; chmod +x "$SB/snap-nopy/python3"
sdother() { sdmake; ( cd "$SD" && mkdir .claude && echo '{}' > .claude/settings.json && echo x > CLAUDE.md && git add .claude CLAUDE.md && git commit -qm other ); }
sdpoke() { printf "$2" | dd of="$SD/.git/index" bs=1 seek="$1" conv=notrunc 2>/dev/null; }   # overwrite bytes of the index at an offset
for kind in "outside the notes" "outside the notes, no python3" "a lock already there" "a lock already there, no python3"; do
  sdother; before="$(git -C "$SD" rev-parse HEAD)"; sdpoke 36 '\0\0\0\0'; P="$PATH"; locked=no
  case "$kind" in *"no python3"*) P="$SB/snap-nopy:$PATH" ;; esac
  case "$kind" in "a lock"*) : > "$SD/.git/index.lock"; locked=yes ;; esac
  out="$(PATH="$P" sn)"; rc=$?; fix="$(sdfix "$out")"; lock=no; [ ! -e "$SD/.git/index.lock" ] || lock=yes
  { [ "$rc" = 1 ] && [ -n "$fix" ] && [ "$lock" = "$locked" ] && [ "$(git -C "$SD" rev-parse HEAD)" = "$before" ]; } \
    && ok "snapshot script: damage to another file's index entry ($kind) fails the job, says how to repair it and leaves no lock of its own" || no "damage to another file's entry ($kind) wrong (rc=$rc, lock=$lock)" "$out"
  ( cd "$SD" && eval "${fix:-false}" ) >/dev/null 2>&1; out="$(PATH="$P" sn)"; rc=$?
  { [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 1 file' && [ "$(git -C "$SD" show HEAD:wiki/new.md)" = new ] && [ "$(git -C "$SD" show HEAD:CLAUDE.md)" = x ]; } \
    && ok "snapshot script: the repair it printed ($kind) works and the waiting note is committed" || no "the printed repair did not work ($kind, rc=$rc)" "$out"
done
# damage git does not notice: one flipped bit marks a note "assume unchanged", so git status passes and its edits would never be committed. The index's own checksum tells.
sdmake; rm "$SD/wiki/new.md"; echo edited > "$SD/wiki/n1.md"; sdpoke 72 '\200'; out="$(sn)"; rc=$?; fix="$(sdfix "$out")"
{ [ "$rc" = 1 ] && <<<"$out" grep -q '^snapshot: git.s index file does not match its own checksum' && [ -n "$fix" ]; } && ok "snapshot script: index damage that hides an edited note from git status fails the job" || no "an edited note was hidden (rc=$rc)" "$out"
( cd "$SD" && eval "${fix:-false}" ) >/dev/null 2>&1; out="$(sn)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(git -C "$SD" show HEAD:wiki/n1.md)" = edited ]; } && ok "snapshot script: the repair brings the hidden edit back into the snapshot" || no "the hidden edit is still not committed (rc=$rc)" "$out"
# healthy indexes that carry another checksum are not called damaged: none at all (index.skipHash) and SHA-256
sdmake; ( cd "$SD" && git config index.skipHash true && echo y >> wiki/n2.md && git add wiki/n2.md ); out="$(sn)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 2 file'; } && ok "snapshot script: an index written without a checksum (index.skipHash) is not called damaged" || no "skipHash index refused (rc=$rc)" "$out"
sdmake; rm -rf "$SD/.git"
if ( cd "$SD" && git init -q --object-format=sha256 . && git config user.email t@t && git config user.name t && git add wiki/n1.md && git commit -qm base ) 2>/dev/null; then out="$(sn)"; rc=$?
  { [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 20 file'; } && ok "snapshot script: a SHA-256 repository is not called damaged" || no "sha256 repository refused (rc=$rc)" "$out"; fi
# the other kit code that asks git status in the agent folder must not leave that lock either: the session-start hook, the dream cycle and the upgrade
for who in session-start dream upgrade; do
  sdother; echo "version=1.2.0-cli" > "$SD/.talos-version"; sdpoke 36 '\0\0\0\0'
  case "$who" in
    session-start) mkdir -p "$SD/hooks"; cp "$KIT"/hooks/*.py "$SD/hooks/"; out="$(printf '{"source":"startup"}' | ( cd "$SD" && CLAUDE_PROJECT_DIR="$SD" python3 hooks/session-start.py 2>&1 ))" ;;
    dream) cp -R "$KIT/scripts/dream" "$SD/scripts/"; cp "$KIT"/scripts/_*.py "$SD/scripts/"; out="$( cd "$SD/scripts/dream" && python3 -c 'import collect; print(sorted(collect.changed_paths(1)))' 2>&1 )" ;;
    upgrade) out="$(bash "$KIT/scripts/upgrade.sh" --into "$SD" --backup-dir "$SB/snap-lock-bak" --no-gate 2>&1)" ;;
  esac
  case "$who" in session-start) ran='hookSpecificOutput' ;; dream) ran='wiki/new\.md' ;; upgrade) ran='git status failed there' ;; esac
  { <<<"$out" grep -q "$ran" && [ ! -e "$SD/.git/index.lock" ]; } && ok "$who: leaves no index.lock when git crashes on the index" || no "$who left an index.lock, or did not run" "$(<<<"$out" tail -5)"
done
# a broken repository nested elsewhere in the folder is not the notes' business: the check of the whole index does not trip over it
sdmake; ( cd "$SD" && git init -q nested && cd nested && git config user.email t@t && git config user.name t && echo a > a && git add a && git commit -qm n && cd .. && git add nested 2>/dev/null && git commit -qm nested && echo garbage > nested/.git/index ); out="$(sn)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 1 file' && ! git -C "$SD" status --porcelain >/dev/null 2>&1; } && ok "snapshot script: a broken nested repository outside the notes does not stop the snapshot" || no "a nested repository stopped the snapshot (rc=$rc)" "$out"
# a commit that fails says why too, and gets no repair steps that would commit again
sdmake; printf '#!/bin/bash\necho "hook: not today" >&2\nexit 1\n' > "$SD/.git/hooks/pre-commit"; chmod +x "$SD/.git/hooks/pre-commit"; before="$(git -C "$SD" rev-parse HEAD)"; out="$( cd "$SD" && bash scripts/weekly-snapshot.sh 2>/dev/null )"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q '^snapshot: git commit failed.*(hook: not today)' && ! <<<"$out" grep -q 'git reset' && [ "$(git -C "$SD" rev-parse HEAD)" = "$before" ]; } && ok "snapshot script: a git commit that fails gives its reason" || no "failed commit gave no reason (rc=$rc)" "$out"
# no repair steps where the index is not what is wrong: a leftover lock
sdmake; : > "$SD/.git/index.lock"; out="$(sn)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q '^snapshot: git add failed' && ! <<<"$out" grep -q 'probably damaged'; } && ok "snapshot script: a leftover index.lock fails the job and is not called a damaged index" || no "index.lock wrong (rc=$rc)" "$out"
# on some damage git fails once and passes when asked again (seen with random bytes in an index): the reason and the repair steps must not need a second failure
REALGIT="$(command -v git)"; mkdir -p "$SB/snap-once"; printf '#!/bin/bash\ncase " $* " in *" status "*) [ -e "%s" ] || { : > "%s"; echo "error: a detail" >&2; echo "fatal: only once" >&2; exit 128; } ;; esac\nexec "%s" "$@"\n' "$SB/snap-once/done" "$SB/snap-once/done" "$REALGIT" > "$SB/snap-once/git"; chmod +x "$SB/snap-once/git"
sdmake; out="$(PATH="$SB/snap-once:$PATH" sn)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q '^snapshot: git status failed.*(fatal: only once)' && <<<"$out" grep -q 'probably damaged'; } && ok "snapshot script: a git status that fails only the first time still gives that failure's reason and the repair steps" || no "a failure that does not repeat lost its reason (rc=$rc)" "$out"
# git's reason can hold bytes of a damaged file name that are not text: it is still shown, not "binary file matches"
mkdir -p "$SB/snap-raw"; printf '#!/bin/bash\ncase " $* " in *" status "*) printf "fatal: bad name \\377\\376 here\\n" >&2; exit 128 ;; esac\nexec "%s" "$@"\n' "$REALGIT" > "$SB/snap-raw/git"; chmod +x "$SB/snap-raw/git"
sdmake; out="$(PATH="$SB/snap-raw:$PATH" LC_ALL="$(locale -a 2>/dev/null | grep -iE '^(C|en_US)\.utf-?8$' | head -1)" sn)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" LC_ALL=C grep -aq '^snapshot: git status failed.*(fatal: bad name .* here)'; } && ok "snapshot script: a reason with bytes that are not text is still shown" || no "a reason that is not text was lost (rc=$rc)" "$out"
# a warning from a git command that worked (a folder it could not open) is still shown, not swallowed with the kept reason
mkdir -p "$SB/snap-warn"; printf '#!/bin/bash\ncase " $* " in *" status "*|*" add "*) echo "warning: stub on $1" >&2 ;; esac\nexec "%s" "$@"\n' "$REALGIT" > "$SB/snap-warn/git"; chmod +x "$SB/snap-warn/git"
sdmake; out="$(PATH="$SB/snap-warn:$PATH" sn)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 1 file' && <<<"$out" grep -q '^warning: stub on status' && <<<"$out" grep -q '^warning: stub on add'; } && ok "snapshot script: git's warnings are still shown when the snapshot works" || no "git's warnings were swallowed (rc=$rc)" "$out"
# a repository git cannot read is not "no repository": exit 1, and no second history is started beside the old one
for kind in "HEAD empty" "HEAD gone" "config garbage"; do for agent in yes no; do
  sdmake; [ "$agent" = no ] || echo "version=1" > "$SD/.talos-version"; cp -R "$SD/.git" "$SB/snap-good-git"
  case "$kind" in "HEAD empty") : > "$SD/.git/HEAD" ;; "HEAD gone") rm -f "$SD/.git/HEAD" ;; *) echo '[[x' > "$SD/.git/config" ;; esac
  out="$(sn)"; rc=$?; cp "$SB/snap-good-git/HEAD" "$SB/snap-good-git/config" "$SD/.git/"
  { [ "$rc" = 1 ] && <<<"$out" grep -q "^snapshot: git cannot read this folder's repository.*(fatal: " && ! <<<"$out" grep -q "made this agent folder's git repository" && [ "$(git -C "$SD" rev-list --count --all)" = 1 ]; } \
    && ok "snapshot script: a damaged repository ($kind, .talos-version: $agent) fails the job and no new history is started" || no "damaged repository ($kind, .talos-version: $agent) not reported (rc=$rc)" "$out"
  rm -rf "$SB/snap-good-git"
done; done
sdmake; echo "version=1" > "$SD/.talos-version"; rm -rf "$SD/.git"; mkdir "$SD/.git"; out="$(sn)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'committed 21 file'; } && ok "snapshot script: a git init that was cut off (nothing in it yet) is still finished in an agent folder" || no "unfinished git init wrong (rc=$rc)" "$out"
# upgrade.sh reads the same git status before its own snapshot commit: a failed one is not "already clean"
for kind in good damaged; do
  UPD="$SB/snap-up-$kind"; mkdir -p "$UPD/memory" "$UPD/wiki" "$UPD/hooks"; echo "version=1.2.0-cli" > "$UPD/.talos-version"; echo x > "$UPD/CLAUDE.md"
  ( cd "$UPD" && git init -q . && git config user.email t@t && git config user.name t && git add -A && git commit -q -m base ); [ "$kind" = good ] || { echo new > "$UPD/wiki/new.md"; : > "$UPD/.git/index"; }
  out="$(bash "$KIT/scripts/upgrade.sh" --into "$UPD" --backup-dir "$SB/snap-up-$kind-bak" --no-gate 2>&1)"; rc=$?; line="$(<<<"$out" grep '^  git: ')"
  if [ "$kind" = good ]; then { [ "$rc" = 0 ] && <<<"$line" grep -q 'already clean'; } && ok "upgrade.sh: a clean repository is still said to be clean" || no "upgrade on a clean repository wrong (rc=$rc)" "$line"
  else { [ "$rc" = 0 ] && <<<"$line" grep -q 'no pre-upgrade snapshot, git status failed' && ! <<<"$line" grep -q 'clean' && [ "$(cat "$SB/snap-up-$kind-bak/tree/wiki/new.md")" = new ]; } && ok "upgrade.sh: a damaged git index is said, never 'already clean', the backup holds the uncommitted note" || no "upgrade on a damaged index ($kind) wrong (rc=$rc)" "$line"; fi
done
sdmake
# the list the .env and personal/ check reads must not be taken as empty when git fails: nothing may be staged or committed unchecked
mkdir -p "$SB/snap-git"; printf '#!/bin/bash\ncase " $* " in *" status "*" -z "*) echo "fatal: stub failure" >&2; exit 128 ;; esac\nexec "%s" "$@"\n' "$REALGIT" > "$SB/snap-git/git"; chmod +x "$SB/snap-git/git"
echo "SECRET=1" > "$SD/memory/.env"; before="$(git -C "$SD" rev-parse HEAD)"
out="$(PATH="$SB/snap-git:$PATH" sn)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q '^snapshot: git status failed' && [ "$(git -C "$SD" rev-parse HEAD)" = "$before" ] && [ -z "$(git -C "$SD" diff --cached --name-only)" ]; } && ok "snapshot script: when git cannot list the changes for the .env and personal/ check, nothing is staged or committed" || no "an unchecked .env was committed (rc=$rc)" "$out"
unset SNX
if grep -v '^[[:space:]]*#' "$KIT/scripts/weekly-snapshot.sh" | grep -v 'echo ' | grep -v 'git init -q || { echo' | grep -qE 'git (push|pull|fetch|reset|clean|checkout|remote|init)|git add (-A|--all|\.)'; then no "the snapshot script contains a command that touches a remote or history"; else ok "snapshot script: contains no push, pull, fetch, reset, clean, checkout, remote, init or sweeping add"; fi

# 8j. a malformed `restricted` is INVALID (never "unrestricted"); harden refuses to write anything invalid
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    if j["id"]=="talos-state-sweep": j["restricted"]="true"
json.dump(d,open(p,"w"))
PY
python3 "$TJ" list | grep talos-state-sweep | grep -q INVALID && ok "list shows a malformed restricted (\"true\") as INVALID, not as full access or restricted" || no "malformed restricted not flagged in list"
python3 "$TJ" enable talos-state-sweep >/dev/null 2>&1 && no "enable accepted restricted:\"true\"" || ok "enable refuses a job whose restricted is not a real boolean"
python3 "$TJ" unregister >/dev/null 2>&1
python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
python3 - "$JF" <<'PY'
import json,sys; p=sys.argv[1]; d=json.load(open(p))
for j in d:
    j.pop("restricted",None); j.pop("allowed_tools",None)
    if j["id"]=="talos-state-sweep": j["notify"]="sms"      # something harden cannot fix
json.dump(d,open(p,"w"))
PY
cp "$JF" "$SB/jobs.before"
out="$(python3 "$TJ" harden --agent-dir "$SB/agent" --kit-dir "$KIT" 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'nothing changed' && cmp -s "$JF" "$SB/jobs.before"; } && ok "harden validates every job first and writes nothing when one would end up invalid" || no "harden wrote or accepted an invalid job (rc=$rc)" "$out"
python3 "$TJ" unregister >/dev/null 2>&1

# 9. against the REAL Chronos, if you point at one: the exact prompt a run would receive, and what is due when
if [ -n "${TALOS_TEST_CHRONOS:-}" ] && [ -x "$TALOS_TEST_CHRONOS/bin/chronos" ]; then
  python3 "$TJ" register --agent-dir "$SB/agent" --kit-dir "$KIT" >/dev/null 2>&1
  CH="$TALOS_TEST_CHRONOS/bin/chronos"
  for id in talos-morning-brief talos-state-sweep; do
    p="$(python3 "$CH" prompt "$id" 2026-10-05 2>&1)"
    if <<<"$p" grep -q 'Never start background tasks' && <<<"$p" grep -q 'FOREGROUND ONLY' && <<<"$p" grep -q "$SB/agent"; then
      ok "real Chronos builds the $id prompt: preamble + locked guard + task, agent path present"
    else no "real Chronos prompt for $id is wrong" "$(<<<"$p" head -3)"; fi
  done
  # the command job, end to end through the real run script: no claude, the indexer is a fake python in a fake venv
  CHVER="$(python3 "$CH" --version 2>&1)"
  if python3 "$CH" field talos-memory-index kind 2>/dev/null | grep '^command$' >/dev/null; then
    ok "real Chronos reads talos-memory-index as a command job ($CHVER)"
    python3 "$CH" prompt talos-memory-index 2026-10-05 >/dev/null 2>&1 && no "real Chronos built a prompt for a command job" || ok "real Chronos has no prompt for it (nothing is sent to Claude)"
    python3 "$TJ" enable talos-memory-index >/dev/null 2>&1
    CHRONOS_NOW=2026-10-05T07:00 python3 "$CH" due 2>&1 | grep '^talos-memory-index|2026-10-05' >/dev/null && ok "real Chronos says the index job is due at 07:00 although it has no prompt.md" || no "command job not due"
    export XDG_DATA_HOME="$SB/data2"; mkdir -p "$XDG_DATA_HOME/talos/venv/bin" "$SB/agent/scripts/memory"; : > "$XDG_DATA_HOME/talos/venv/.talos-memory-ok"
    cp "$KIT/scripts/memory/refresh-index.sh" "$SB/agent/scripts/memory/"; rm -f "$SB/index.calls"
    printf '#!/bin/bash\necho "FAKE-PY $*" >> "%s/index.calls"\necho "indexed 3 files"\n' "$SB" > "$XDG_DATA_HOME/talos/venv/bin/python"; chmod +x "$XDG_DATA_HOME/talos/venv/bin/python"
    mkdir -p "$SB/nobin"; printf '#!/bin/bash\necho "claude was called" >> "%s/claude.called"\nexit 1\n' "$SB" > "$SB/nobin/claude"; chmod +x "$SB/nobin/claude"
    python3 - "$CHRONOS_CONFIG" "$SB/nobin/claude" <<'PY'
import json,sys; p=sys.argv[1]; c=json.load(open(p)); c["claude_bin"]=sys.argv[2]; json.dump(c,open(p,"w"))
PY
    CHRONOS_POLL_S=1 bash "$TALOS_TEST_CHRONOS/bin/chronos-run.sh" talos-memory-index 2026-10-05 >/dev/null 2>&1
    { [ -f "$HOME/.chronos/state/ran-talos-memory-index-2026-10-05" ] && grep -q "FAKE-PY .*mem_index.py --quiet" "$SB/index.calls" && [ ! -e "$SB/claude.called" ]; } \
      && ok "a real Chronos run of the index job runs the indexer, marks the day done and never starts claude" || no "real Chronos command run wrong" "$(ls "$HOME/.chronos/state" 2>&1 | head -3)"
    unset XDG_DATA_HOME
  else echo "  skip real-Chronos command-job checks (this Chronos predates 0.2.1)"; fi
  # Chronos 0.2 honours the per-job `model` key (0.1 has no jobenv command and ignores it)
  env_out="$(python3 "$CH" jobenv talos-state-sweep 2>&1)"
  if <<<"$env_out" grep -q 'CH_JOB_MODEL'; then
    <<<"$env_out" grep -q "CH_JOB_MODEL=.\?sonnet" && ok "real Chronos reads the shipped per-job model (the state sweep runs with --model sonnet)" || no "real Chronos did not pick up model: sonnet" "$env_out"
    <<<"$(python3 "$CH" jobenv talos-morning-brief 2>&1)" grep -q "CH_JOB_MODEL=''\|CH_JOB_MODEL=$" && ok "real Chronos: the morning brief pins no model (inherits your default)" || no "brief model not empty" "$(python3 "$CH" jobenv talos-morning-brief 2>&1 | head -3)"
  else echo "  skip per-job model check (this Chronos predates 0.2)"; fi
  # Chronos 0.2.2: the restriction is real. Chronos validates allowed_tools and silently falls back to a SAFE default list if
  # one entry is malformed, so assert that OUR rules came through verbatim (they validated) and that the built-ins stay narrow.
  jenv="$(python3 "$CH" jobenv talos-morning-brief 2>&1)"
  if <<<"$jenv" grep -q 'CH_RESTRICTED'; then
    for id in talos-morning-brief talos-state-sweep; do
      jenv="$(python3 "$CH" jobenv "$id" 2>&1)"
      want="$(python3 - "$JF" "$id" <<'PY'
import json,sys
print(",".join({x["id"]:x for x in json.load(open(sys.argv[1]))}[sys.argv[2]]["allowed_tools"]))
PY
)"
      { <<<"$jenv" grep -q '^CH_RESTRICTED=1$' && <<<"$jenv" grep -qF "CH_EV_ALLOWED='$want'" && <<<"$jenv" grep -q '^CH_EV_MCP=strict$' \
        && ! printf '%s' "$jenv" | grep '^CH_EV_TOOLS=' | grep -Eq 'WebFetch|WebSearch|Task|Agent'; } \
        && ok "real Chronos 0.2.2 runs $id restricted: our tool list validates as written, no web tools, no MCP server loads" || no "real Chronos did not adopt the restriction for $id" "$jenv"
      python3 "$CH" prompt "$id" 2026-10-05 2>&1 | grep 'This job is RESTRICTED. Your tools are limited to:' >/dev/null && ok "real Chronos tells $id its tool list in the prompt" || no "prompt for $id does not state the restriction"
    done
  else echo "  skip restricted-job checks (this Chronos predates 0.2.2)"; fi
  python3 "$TJ" enable talos-morning-brief >/dev/null 2>&1
  due="$(CHRONOS_NOW=2026-10-05T07:20 python3 "$CH" due --dry 2>&1)"
  <<<"$due" grep -q '^talos-morning-brief|2026-10-05' && ok "real Chronos says the brief is due Monday 07:20" || no "brief not due when it should be" "$due"
  due="$(CHRONOS_NOW=2026-10-03T07:20 python3 "$CH" due --dry 2>&1)"
  <<<"$due" grep -q 'talos-morning-brief' && no "brief is due on a Saturday" "$due" || ok "real Chronos does not schedule the brief on a Saturday"
else
  echo "  skip real-Chronos checks (set TALOS_TEST_CHRONOS=/path/to/chronos to run them)"
fi

echo "  jobs: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
