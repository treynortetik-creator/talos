#!/usr/bin/env bash
# test-hooks.sh -- the enforcement hooks: append-only guard, sub-agent log, statusline, channel debt.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
REALHOME="$HOME"
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
export XDG_STATE_HOME="$SB/state" XDG_CONFIG_HOME="$SB/cfg" XDG_DATA_HOME="$SB/data"
unset CHRONOS_CONFIG CHRONOS_RUN

A="$SB/agent"; rm -rf "$A"; mkdir -p "$A/hooks" "$A/memory" "$A/wiki" "$A/scripts"
cp "$KIT"/hooks/*.py "$A/hooks/"
SD="$(cd "$A" && python3 -c 'import sys; sys.path.insert(0, "hooks"); import _talos_common as C; print(C.state_dir())')"
H() { local hook="$1"; shift; ( cd "$A" && python3 "hooks/$hook" "$@" 2>"$SB/stderr" ); }
js() { python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1"; }

# ---------------------------------------------------------------- state folder
case "$SD" in "$XDG_STATE_HOME"/talos/agent-*) ok "hook state lives under XDG_STATE_HOME/talos/<name>-<hash>, outside the agent folder" ;; *) no "unexpected state dir: $SD" ;; esac

# ================================================================ D2 append-only guard
python3 -c "open('$A/memory/2026-10-01.md','w').write('x' * 1000)"
mkdir -p "$SB/other"
W() { printf '{"tool_name":"Write","tool_input":{"file_path":%s,"content":%s}}' "$(js "$1")" "$(js "$2")" | H append-only-guard.py; }
out="$(W "$A/memory/2026-10-01.md" "short")"
printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin)["hookSpecificOutput"]; assert d["permissionDecision"]=="ask" and "SHRINK" in d["permissionDecisionReason"]' 2>/dev/null \
  && ok "append-only guard: a Write that shrinks a daily log asks first" || no "append-only guard: no ask on shrink" "$out"
out="$(W "$A/memory/2026-10-01.md" "$(python3 -c "print('y' * 1200)")")"
[ "$out" = "{}" ] && ok "append-only guard: a Write that grows the file passes" || no "growth blocked" "$out"
printf 'artifact\n' > "$A/memory/real-artifact.md"; printf 'x\n' > "$SB/other/outside.md"
printf '{"agent_type":"general-purpose","description":"audit the notes","last_assistant_message":"Wrote memory/real-artifact.md and memory/invented-path.md."}' | H agent-log.py
grep -q 'memory/real-artifact.md' "$A/memory/agent-log.md" 2>/dev/null && ! grep -q 'invented-path' "$A/memory/agent-log.md" \
  && ok "agent log: lists an artifact that exists, and not one that was only claimed" || no "agent log artifacts wrong" "$(cat "$A/memory/agent-log.md" 2>/dev/null)"
out="$(python3 -I "$KIT/scripts/tests/test_channel_debt_sleep.py" 2>&1)" && ok "a sleeping Mac still owes a reply" || no "lost reply" "$out"
D() { H channel-debt.py "$@"; }
# talos-app: the Talos app's own channel arms the debt and its reply tool pays it
rm -f "$SD"/channel-debt*.json
printf '%s' '{"session_id":"APP1","prompt":"<channel source=\"talos-app\" chat_id=\"c-1\">hello</channel>"}' | D arm
[ -s "$SD/channel-debt-APP1.json" ] && ok "channel debt: a source=talos-app prompt records a debt" || no "talos-app prompt did not arm"
printf '{"session_id":"APP1","tool_name":"mcp__talos-app__reply","tool_input":{}}' | D clear
[ ! -e "$SD/channel-debt-APP1.json" ] && ok "channel debt: mcp__talos-app__reply pays it" || no "talos-app reply did not clear"

# ================================================================ S2 check-vault
V="$SB/vault"; mkdir -p "$V/journal" "$XDG_CONFIG_HOME/talos"
printf '# my private terms\nzebra-clinic\nOakridge\n' > "$V/_guard-terms.txt"
CV() { printf '%s' "$1" | H check-vault.py; }
payload() { printf '{"tool_name":"Write","tool_input":{"file_path":%s,"content":%s}}' "$(js "$1")" "$(js "$2")"; }
printf '%s\n' "$V" > "$XDG_CONFIG_HOME/talos/vault-dir"
out="$(CV "$(payload "$A/wiki/x.md" "She goes to Zebra-Clinic on Fridays.")")"
printf '%s' "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin)["hookSpecificOutput"]; assert d["permissionDecision"]=="ask" and "zebra-clinic" in d["permissionDecisionReason"].lower()' 2>/dev/null \
  && ok "vault guard: a guard term (any case) headed outside the vault asks first" || no "vault guard did not ask" "$out"
out="$(CV "$(payload "$V/journal/a.md" "She goes to Zebra-Clinic on Fridays.")")"
[ "$out" = "{}" ] && ok "vault guard: writing the same text INSIDE the vault is allowed" || no "vault write blocked" "$out"
# ================================================================ S7 hands-free
HF() { H hands-free.py "$@"; }
LONG="$(python3 -c "print('word ' * 120)")"
rp() { printf '{"tool_name":"mcp__plugin_imessage_imessage__reply","tool_input":{"chat_id":"1","text":%s,"files":%s}}' "$(js "$1")" "$2"; }
HF on 30 | grep -q '30 minutes' && ok "hands-free on 30 opens a 30-minute window" || no "hands-free on wrong"
rp "$LONG" '[]' | HF note; out="$(printf '{}' | HF check)"
<<<"$out" grep -q 'HANDS-FREE MODE' && <<<"$out" grep -q 'tts.sh file' && ok "hands-free: a long text-only chat reply is blocked and told how to make audio" || no "long reply not blocked" "$out"
rp "$LONG" '["/tmp/x.m4a"]' | HF note; out="$(printf '{}' | HF check)"
[ -z "$out" ] && ok "hands-free: the same reply WITH an audio file attached pays the debt" || no "audio did not pay" "$out"
# a long HANDOFF.md keeps its start and names the file (#2195)
out="$(python3 -I "$KIT/scripts/tests/test_session_handoff.py" 2>&1)"; [ "$?" = 0 ] && ok "session start: a long HANDOFF keeps In flight, and its cut names the file (#2195)" || no "session-start handoff tests failed" "$(tail -5 <<<"$out")"
# a log or correction dated tomorrow, after the Mac moved west across midnight (#2204)
out="$(python3 -I "$KIT/scripts/tests/test_log_after_moving_west.py" 2>&1)"; [ "$?" = 0 ] && ok "session start and compaction guard: what was written after midnight still shows after moving west (#2204)" || no "moved-west tests failed" "$(tail -5 <<<"$out")"

# ================================================================ v1.1.2: symlink containment (a symlinked PARENT is as bad as a symlinked file)
OUT="$SB/outside"; rm -rf "$OUT"; mkdir -p "$OUT/memory" "$OUT/scripts"
printf 'SECRET-OUTSIDE-STATE\n' > "$OUT/memory/STATE.md"; printf 'SECRET-OUTSIDE-HANDOFF\n' > "$OUT/memory/HANDOFF.md"
printf 'SECRET-OUTSIDE-LOG\n' > "$OUT/memory/$(date +%Y-%m-%d).md"
mkagent() { local d="$1"; rm -rf "$d"; mkdir -p "$d/hooks" "$d/wiki/people" "$d/scripts" "$d/.claude"; cp "$KIT"/hooks/*.py "$d/hooks/"; }
SS() { printf '{"source":"startup"}' | ( cd "$1" && CLAUDE_PROJECT_DIR="$1" python3 hooks/session-start.py 2>/dev/null ); }

# control: a REAL memory folder is injected (so the symlink cases below can fail)
A2="$SB/agent2"; mkagent "$A2"; mkdir -p "$A2/memory"; printf 'REAL-STATE-MARK\n' > "$A2/memory/STATE.md"; printf 'REAL-HANDOFF-MARK\n' > "$A2/memory/HANDOFF.md"
ctx="$(SS "$A2")"; { <<<"$ctx" grep -q 'REAL-STATE-MARK' && <<<"$ctx" grep -q 'REAL-HANDOFF-MARK'; } && ok "containment control: a normal memory/ folder is read and injected" || no "control failed: real memory not injected" "$ctx"

# 1. memory/ is a symlink to a folder OUTSIDE the project: nothing from it reaches the context
rm -rf "$A2/memory"; ln -s "$OUT/memory" "$A2/memory"
ctx="$(SS "$A2")"
{ ! <<<"$ctx" grep -q 'SECRET-OUTSIDE'; } && ok "session start: a symlinked PARENT (memory/ -> elsewhere) is not read: no STATE, HANDOFF or daily log leaks into the context" || no "a symlinked memory/ was READ" "$(printf '%s' "$ctx" | grep -o 'SECRET-OUTSIDE[A-Z-]*' | sort -u)"
# 1b. a symlinked file inside a real folder (the old check) is still refused
rm -f "$A2/memory"; mkdir -p "$A2/memory"; ln -s "$OUT/memory/STATE.md" "$A2/memory/STATE.md"; printf 'REAL-HANDOFF-MARK\n' > "$A2/memory/HANDOFF.md"
ctx="$(SS "$A2")"; { ! <<<"$ctx" grep -q 'SECRET-OUTSIDE-STATE' && <<<"$ctx" grep -q 'REAL-HANDOFF-MARK'; } && ok "session start: a symlinked FILE is refused and its real neighbours still read" || no "symlinked file read, or the neighbour lost"
for i in 1 2 3 4 5 6; do printf -- '---\ntitle: n%s\ntype: concept\nupdated: 2026-10-01\ntags: [a]\n---\nbody [[n1]] [[n2]]\n' "$i" > "$A2/wiki/n$i.md"; done
MARK="$SB/lint-ran"; rm -f "$MARK"
printf 'import sys\nopen("%s","a").write("RAN\\n")\nprint("clean: 0 errors")\n' "$MARK" > "$OUT/scripts/wiki-lint.py"
rm -rf "$A2/scripts"; ln -s "$OUT/scripts" "$A2/scripts"
SS "$A2" >/dev/null; [ ! -e "$MARK" ] && ok "session start: a symlinked scripts/ is never executed (the wiki linter does not run from outside the project)" || no "EXECUTED a script behind a symlinked scripts/ folder"
rm -f "$A2/scripts"; mkdir -p "$A2/scripts"; cp "$OUT/scripts/wiki-lint.py" "$A2/scripts/wiki-lint.py"; rm -f "$A2/memory/.last-lint"
SS "$A2" >/dev/null; [ -e "$MARK" ] && ok "lint control: the same linter in a REAL scripts/ folder does run when due" || no "lint control failed: the linter never ran, so the symlink test above proves nothing"
rm -f "$MARK"; rm -rf "$A2/wiki"; ln -s "$OUT" "$A2/wiki"; rm -f "$A2/memory/.last-lint"
SS "$A2" >/dev/null; [ ! -e "$MARK" ] && ok "session start: a symlinked wiki/ is not scanned or linted" || no "linted a symlinked wiki/"
rm -f "$A2/wiki"; mkdir -p "$A2/wiki"

A3="$SB/agent3"; mkagent "$A3"; rm -rf "$OUT/memory/agent-log.md"; ln -s "$OUT/memory" "$A3/memory"
printf '{"agent_type":"worker","description":"through a link","last_assistant_message":"done"}' | ( cd "$A3" && python3 hooks/agent-log.py 2>/dev/null )
[ ! -e "$OUT/memory/agent-log.md" ] && ok "agent log: nothing is appended through a symlinked memory/" || no "agent-log wrote through a symlinked parent"
out="$(printf '{"model":{"display_name":"Opus"}}' | ( cd "$A3" && python3 hooks/statusline.py ))"; <<<"$out" grep -q 'handoff:' && no "status line stat()ed HANDOFF.md through a symlinked memory/" "$out" || ok "status line: no handoff age is read through a symlinked memory/"
# ================================================================ v1.1.2: FAIL OPEN in a live session, FAIL CLOSED when unattended
HU() { local hook="$1"; shift; ( cd "$A" && CHRONOS_RUN=1 python3 "hooks/$hook" "$@" 2>"$SB/stderr" ); }
denied() { printf '%s' "$1" | python3 -c 'import json,sys; d=json.load(sys.stdin)["hookSpecificOutput"]; sys.exit(0 if d["permissionDecision"]=="deny" else 1)' 2>/dev/null; }

# pre-tool-guard (exit code protocol): garbage input = an internal error
printf 'not json' | ( cd "$A" && python3 hooks/pre-tool-guard.py 2>/dev/null ); r1=$?
printf 'not json' | ( cd "$A" && CHRONOS_RUN=1 python3 hooks/pre-tool-guard.py 2>/dev/null ); r2=$?
printf 'not json' | ( cd "$A" && TALOS_UNATTENDED=1 python3 hooks/pre-tool-guard.py 2>/dev/null ); r3=$?
{ [ "$r1" = 0 ] && [ "$r2" = 2 ] && [ "$r3" = 2 ]; } && ok "pre-tool guard: an internal error fails OPEN in a live session (exit 0) and CLOSED when unattended (exit 2, CHRONOS_RUN or TALOS_UNATTENDED)" || no "pre-tool guard fail modes wrong (live=$r1 chronos=$r2 manual=$r3)"
printf '{"tool_name":"Bash","tool_input":{"command":"ls"}}' | ( cd "$A" && CHRONOS_RUN=1 python3 hooks/pre-tool-guard.py 2>/dev/null ); r4=$?
printf '{"tool_name":"Bash","tool_input":{"command":"git add -A"}}' | ( cd "$A" && CHRONOS_RUN=1 python3 hooks/pre-tool-guard.py 2>/dev/null ); r5=$?
{ [ "$r4" = 0 ] && [ "$r5" = 2 ]; } && ok "pre-tool guard: unattended it still allows a normal command and still refuses a bad one" || no "unattended verdicts wrong (ls=$r4 add -A=$r5)"

# the three JSON guards: a payload that makes them raise (tool_input is a list)
BADIN='{"tool_name":"Write","tool_input":["not","a","dict"]}'     # (timeline-guard treats a non-dict tool_input as "nothing to judge"; its error path is exercised below)
for g in append-only-guard.py check-vault.py; do
  if [ "$g" = check-vault.py ]; then mkdir -p "$V"; printf 'zebra-clinic\n' > "$V/_guard-terms.txt"; printf '%s\n' "$V" > "$XDG_CONFIG_HOME/talos/vault-dir"; fi
  live="$(printf '%s' "$BADIN" | H "$g")"; un="$(printf '%s' "$BADIN" | HU "$g")"
  if [ "$g" = check-vault.py ]; then rm -f "$XDG_CONFIG_HOME/talos/vault-dir"; fi
  { [ "$live" = "{}" ] && denied "$un" && <<<"$un" grep -q 'unattended'; } && ok "$g: an unexpected error is allowed in a live session and DENIED (with the reason) when unattended" || no "$g fail modes wrong" "live=[$live] unattended=[$un]"
done
# timeline-guard: a broken or missing wiki-lint.py is the realistic internal error
mkdir -p "$A/wiki/people"; printf -- '---\ntitle: x\ntype: person\nupdated: 2026-10-01\ntags: [a]\n---\nbody\n\n<!-- TIMELINE:APPEND-ONLY -->\n' > "$A/wiki/people/tl.md"
mv "$A/scripts/wiki-lint.py" "$SB/wiki-lint.hold" 2>/dev/null || true
TLW="$(printf '{"tool_name":"Write","tool_input":{"file_path":"%s","content":"x\\n\\n<!-- TIMELINE:APPEND-ONLY -->\\n- 2026-10-02 | a | src | high\\n"}}' "$A/wiki/people/tl.md")"
live="$(printf '%s' "$TLW" | H timeline-guard.py)"; un="$(printf '%s' "$TLW" | HU timeline-guard.py)"
{ [ "$live" = "{}" ] && denied "$un"; } && ok "timeline guard: with wiki-lint.py missing a live session is allowed through and an unattended run is blocked" || no "timeline guard missing-lint modes wrong" "live=[$live] un=[$un]"
mv "$SB/wiki-lint.hold" "$A/scripts/wiki-lint.py" 2>/dev/null || true

# an `ask` has nobody to answer it when unattended: it becomes a deny
out="$(W "$A/memory/2026-10-01.md" "short")"; un="$(printf '{"tool_name":"Write","tool_input":{"file_path":"%s","content":"short"}}' "$A/memory/2026-10-01.md" | HU append-only-guard.py)"
{ <<<"$out" grep -q '"ask"' && denied "$un" && <<<"$un" grep -q 'nobody to ask'; } && ok "append-only guard: the shrink check asks in a live session and denies when unattended" || no "ask not converted" "live=[$out] un=[$un]"
printf 'zebra-clinic\n' > "$V/_guard-terms.txt"; printf '%s\n' "$V" > "$XDG_CONFIG_HOME/talos/vault-dir"
un="$(printf '%s' "$(payload "$A/wiki/x.md" "Zebra-Clinic")" | HU check-vault.py)"; rm -f "$XDG_CONFIG_HOME/talos/vault-dir"
denied "$un" && ok "vault guard: a term headed outside the vault is denied (not asked) when unattended" || no "vault guard ask not converted" "$un"
# Deliver the alarm as soon as the hook arms it.
timeout_verdict() {
  (cd "$A" && CHRONOS_RUN="$1" python3 - "${2:-pre-tool-guard}" <<'PY'
import runpy, signal, sys
signal.alarm = lambda seconds: signal.raise_signal(signal.SIGALRM)
runpy.run_path("hooks/%s.py" % sys.argv[1], run_name="__main__")
PY
  )
}
out="$(timeout_verdict 1 2>/dev/null)"; rc=$?
[ "$rc" = 2 ] && [ -z "$out" ] && ok "timeout blocks unattended" || no "timeout let a command through"
out="$(timeout_verdict '')"; rc=$?
[ "$rc" = 0 ] && grep -q '"permissionDecision": "ask"' <<<"$out" && ok "timeout asks when live" || no "timeout never asked" "$out"
un="$(timeout_verdict 1 append-only-guard)"; out="$(timeout_verdict '' append-only-guard)"
{ denied "$un" && grep -q 'did not finish' <<<"$un" && grep -q '"permissionDecision": "ask"' <<<"$out" && grep -q 'timed out checking' <<<"$out"; } && ok "shared guard timeout denies unattended and asks live" || no "shared guard timeout" "unattended=[$un] live=[$out]"
rm -f "$XDG_CONFIG_HOME/talos/vault-dir"
bp() { local payload="$1"; shift; ( cd "$A" && python3 -c '
import os, subprocess, sys
r, w = os.pipe(); os.close(r)
print(subprocess.run(sys.argv[2:], input=sys.argv[1].encode(), stdout=w, stderr=subprocess.DEVNULL).returncode)' "$payload" "$@" ); }
SHRINK="$(printf '{"tool_name":"Write","tool_input":{"file_path":%s,"content":"short"}}' "$(js "$A/memory/2026-10-01.md")")"
OTHER="$(printf '{"tool_name":"Write","tool_input":{"file_path":%s,"content":"x"}}' "$(js "$A/memory/notes.md")")"
printf 'zebra-clinic\n' > "$V/_guard-terms.txt"; printf '%s\n' "$V" > "$XDG_CONFIG_HOME/talos/vault-dir"
TERM_OUT="$(payload "$A/wiki/x.md" "Zebra-Clinic")"; TERM_OK="$(payload "$A/wiki/x.md" "nothing private")"
for spec in "append-only-guard.py|$SHRINK|$OTHER" "check-vault.py|$TERM_OUT|$TERM_OK"; do
  g="${spec%%|*}"; rest="${spec#*|}"; bad="${rest%%|*}"; fine="${rest#*|}"
  live="$(bp "$bad" python3 "hooks/$g")"; un="$(CHRONOS_RUN=1 bp "$bad" python3 "hooks/$g")"
  { [ "$live" = 2 ] && [ "$un" = 2 ]; } && ok "$g: an ask (live) or deny (unattended) that cannot be written exits 2 (block), not 120" || no "$g unwritable verdict: live rc=$live, unattended rc=$un (want 2 and 2)"
  a="$(bp "$fine" python3 "hooks/$g")"; [ "$a" = 0 ] && ok "$g: an allow that cannot be written exits 0, not 120" || no "$g unwritable allow: rc=$a (want 0)"
  live="$(bp "$BADIN" python3 "hooks/$g")"; un="$(CHRONOS_RUN=1 bp "$BADIN" python3 "hooks/$g")"
  { [ "$live" = 0 ] && [ "$un" = 2 ]; } && ok "$g: an internal error with stdout unwritable: live allows (0), unattended blocks (2)" || no "$g guard_failed unwritable: live rc=$live, unattended rc=$un (want 0 and 2)"
done
# ================================================================ timeline guard (its own suite, run here so "all hook tests" is one command)
if [ "${TALOS_SELF_TEST_SUITES:-run}" = skip ]; then ok "skipped, run on its own by the caller: test-timeline-guard.sh"; else
tg="$(bash "$KIT/scripts/test-timeline-guard.sh" 2>&1)"; tg_rc=$?
tg_sum="$(printf '%s' "$tg" | grep -E 'PASS [0-9]+ +FAIL [0-9]+' | tail -1 | sed 's/^ *//')"
[ "$tg_rc" -eq 0 ] && ok "timeline guard: scripts/test-timeline-guard.sh passes ($tg_sum)" || no "timeline guard suite failed" "$(printf '%s' "$tg" | grep FAIL | head -5)"
fi
# ---- mod-fallback.py: what the Talos mod needs when Claude Code passes its Stop and PreModelSwitch hooks by (a Team or
MH="$SB/talos-app"; mkdir -p "$MH"
MF() { ( cd "$A" && TALOS_APP_HOME="$MH" python3 hooks/mod-fallback.py 2>"$SB/stderr" ); }
SID="sess_abc-1"
out="$(printf '{"hook_event_name":"Stop","session_id":"%s","stop_hook_active":false,"background_tasks":[{"id":"bash_1","type":"shell","status":"running","description":"dev server","command":"pnpm dev","extra":"x"}],"session_crons":[]}' "$SID" | MF)"; rc=$?
f="$MH/state/agents-stop/$SID.json"
{ [ "$rc" = 0 ] && [ -z "$out" ] && python3 -c '
import json, os, stat, sys
d = json.load(open(sys.argv[1]))
t = d["background_tasks"][0]
assert d["v"] == 1 and d["session_id"] == sys.argv[2] and isinstance(d["at"], int)
assert t == {"id": "bash_1", "type": "shell", "status": "running", "description": "dev server", "command": "pnpm dev"}, t
assert stat.S_IMODE(os.stat(sys.argv[1]).st_mode) == 0o600
' "$f" "$SID"; } && ok "mod-fallback Stop: background_tasks go to state/agents-stop/<session>.json (0600, known fields only), nothing printed" || no "mod-fallback Stop did not write the file" "rc=$rc out=$out $(cat "$SB/stderr")"
printf '{"hook_event_name":"Stop","session_id":"../x","background_tasks":[]}' | MF
out="$(python3 "$KIT/scripts/tests/test_vault_guard_terms.py" 2>&1)" && ok "vault guard: a term is found over a line break, with a curly apostrophe, a two-part accent or a byte order mark in the list" || no "test_vault_guard_terms.py failed" "$out"
out="$(python3 "$KIT/scripts/tests/test_vault_guard_spellings.py" 2>&1)" && ok "vault guard: a bulleted or quoted list line guards its name, and a term is found in italics, over a wrapped comment and without its accent" || no "test_vault_guard_spellings.py failed" "$out"
out="$(python3 "$KIT/scripts/tests/test_channel_debt_threads.py" 2>&1)" && ok "channel debt: a reply in one thread does not pay for a message in another" || no "test_channel_debt_threads.py failed" "$out"
export HOME="$REALHOME"
echo "  hooks: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
