#!/usr/bin/env bash
b_known(){ mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"; }
behind_world(){ reset_world; B="$HOME/agentB"; bash "$KIT1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; b_known; }      # a second folder, B, that the app knows
from_kit(){ local was="$KIT" rc; KIT="$1"; shift; publish "$@" >/dev/null; rc=$?; KIT="$was"; return $rc; }      # publish, from an edited copy of the kit
words(){ [ -d "$1" ] || cp -R "$KIT" "$1"; echo "$2" >> "$1/wiki/README.md"; }
kit_src3(){ words "$SB/kit-src3" "Words of the full-disk release."; }
release_74(){ kit_src3;  from_kit "$SB/kit-src3" "1.7.4-ok" key1 "$SB/src74" --migration "${D}0100:one:plain" --migration "${D}0101:two:plain"; }

if part folders1; then
reset_world; B="$HOME/agentB"; bash "$KIT1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1
for n in 1 2; do mkdir -p "$TALOS_APP_HOME/last-good/$n"; done
printf '{"agent_dir":"%s"}' "$A" > "$TALOS_APP_HOME/last-good/1/meta.json"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
W14="$(hash_any "$V" "$A" "$B")"; out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(hash_any "$V" "$A" "$B")" = "$W14" ]; } && ok "folders: nothing is behind, so nothing is changed (exit 0)" || no "folders changed something with nothing to do (rc=$rc)" "$out"
runtty -- "$(BIN)" update --agent "$A" --source "$SRC" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && grep -q "^version=$V2\$" "$B/.talos-version" && cmp -s "$B/wiki/README.md" "$V/current/talos-kit/agent-files/wiki/README.md" && [ ! -e "$TALOS_APP_HOME/agent-request.json" ]; } \
  && ok "folders: a folder left behind follows the release current names, and no restart is asked for" || no "folders left B behind (rc=$rc)" "$out"
out="$(runtty -- "$(BIN)" rollback --agent "$A" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cur)" = "releases/$V2" ] && <<<"$out" grep -q "Agent $B is on $V2"; } && ok "a rollback still sees the other folder, which needs current" || no "rollback did not see the other folder (rc=$rc)" "$out"
guards(){ python3 - "$1" "$B/.claude/settings.json" <<'PY'
import json, sys
p = sys.argv[2]; s = json.load(open(p)); pre = s["hooks"]["PreToolUse"]
of = lambda n: [e for e in pre if any(n in h["command"] for h in e["hooks"])]
if sys.argv[1] == "old":
    pre.remove(of("action-rules.py")[0]); of("pre-tool-guard.py")[0]["matcher"] = "Bash"; of("check-vault.py")[0].pop("matcher"); json.dump(s, open(p, "w"))
sys.exit([e.get("matcher") for n in ("action-rules.py", "pre-tool-guard.py", "check-vault.py") for e in of(n)] != ["Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.*", "Bash|Write|Edit|MultiEdit|NotebookEdit", None])
PY
}
reset_world; B="$A"; guards old && no "setup: the old folder already has the guards"
printf 'version=1.0.0\n' > "$B/.talos-version"
out="$(runtty -- "$(BIN)" update --agent "$B" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && guards new && [ "$(mv_of "$B")" = "$V1" ]; } \
  && ok "add missing guards to an older kit" || no "missing guard after update" "$out"
reset_world; B="$A"; printf 'version=1.0.0\n' > "$B/.talos-version"
own(){ python3 - "$B/.claude/settings.json" "$B" "$1" <<'PY'
import json, sys
p, agent, what = sys.argv[1:]; s = json.load(open(p)); pre = s["hooks"]["PreToolUse"]
of = lambda n: [(e, h) for l in s["hooks"].values() for e in l for h in e["hooks"] if n in h["command"]]
if what == "set":
    of("permission-relay.py")[0][1]["command"] = "python3 %s/hooks/permission-relay.py" % agent
    of("action-rules.py")[0][1]["async"] = True; of("pre-tool-guard.py")[0][0]["matcher"] = "Bash|Write"; of("pre-tool-guard.py")[0][1]["command"] = "python3 hooks/pre-tool-guard.py"
    s["disableAllHooks"] = True; json.dump(s, open(p, "w"))
sys.exit([len(of(n)) for n in ("permission-relay.py", "action-rules.py", "pre-tool-guard.py")] != [1, 1, 2])
PY
}
own set; out="$(runtty -- "$(BIN)" update --agent "$B" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && own look && <<<"$out" grep -q 'permission-relay.py: left as it is' && <<<"$out" grep -q 'action-rules.py: your entry also sets async' \
  && <<<"$out" grep -q 'pre-tool-guard.py: added for Edit|MultiEdit|NotebookEdit only' && <<<"$out" grep -q 'has disableAllHooks'; } \
  && ok "an entry that may be the owner's stays, is named, and no hook runs twice" || no "the owner's entries were not kept and named (rc=$rc)" "$out"
R="$V/releases/$V1/talos-kit"; out="$(python3 "$R/scripts/plugin-settings.py" reconcile --agent "$B" --old-release "$R" --new-release "$R" 2>&1)"
{ own look && ! <<<"$out" grep -q 'kept your removal' && <<<"$out" grep -q 'pre-tool-guard.py: kept as you have it'; } && ok "the next update calls none of them removed" || no "a kept entry was called removed" "$out"
fi
if part folders-stop1; then
reset_world; B="$HOME/agentB"; C="$HOME/agentC"
for a in "$B" "$C"; do bash "$KIT1/install.sh" --agent-dir "$a" --no-chronos >/dev/null 2>&1; done
for n in 1 2; do mkdir -p "$TALOS_APP_HOME/last-good/$n"; done
printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/1/meta.json"; printf '{"agent_dir":"%s"}' "$C" > "$TALOS_APP_HOME/last-good/2/meta.json"
publish "1.6.5-stop" key1 "$SB/src14s" --migration "${D}0080:one:plain" --migration "${D}0081:two:slowundo" --hook "UserPromptSubmit||new-guard.py" >/dev/null
runtty -- "$(BIN)" update --agent "$A" --source "$SB/src14s" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"
[ "$(cur)" = releases/1.6.5-stop ] && [ "$(mv_of "$B")" = "$V1" ] && [ "$(mv_of "$C")" = "$V1" ] || no "setup of the stop cases: current $(cur), B on $(mv_of "$B"), C on $(mv_of "$C")"
settle_sandbox; tar --format=pax -cf "$SB/stop.tar" -C "$HOME" .
stop_world(){ settle_sandbox; chmod -R u+w "$HOME"; rm -rf "$HOME"; mkdir -p "$HOME"; tar -xpf "$SB/stop.tar" -C "$HOME"; : > "$TALOS_TEST_LOG"; rm -f "$TALOS_TEST_LOG.half" "$TALOS_TEST_HOLD" "$TALOS_TEST_HOLD.up" "$TALOS_TEST_HOLD.bad"
  B0="$(hash_any "$B/.claude/settings.json" "$B/.talos-version")"; C0="$(hash_any "$C")"; }
b_undone(){ [ "$(hash_any "$B/.claude/settings.json" "$B/.talos-version")" = "$B0" ] && [ ! -e "$TALOS_TEST_LOG.half" ] && [ "$(hash_any "$C")" = "$C0" ] && [ ! -e "$TALOS_APP_HOME/agent-request.json" ]; }
b_state(){ printf 'exit %s, leftover %s, B on %s, C on %s\n%s' "$rc" "$(ls "$TALOS_TEST_LOG.half" 2>/dev/null)" "$(mv_of "$B")" "$(mv_of "$C")" "$(tail -9 <<<"$out")"; }
logged(){ local i; for i in $(seq 1 300); do grep -q "^$1" "$TALOS_TEST_LOG" && return 0; sleep 0.1; done; return 1; }
verb_args(){ case "$1" in folders) echo folders ;; *) echo "update --agent $B" ;; esac; }
while read -r verb sig start undo want; do
  stop_world; touch "$TALOS_TEST_HOLD"; [ "$start" = itself ] || touch "$TALOS_TEST_HOLD.up"; [ "$undo" = works ] || touch "$TALOS_TEST_HOLD.bad"; rm -f "$SB/pid14"
  runtty --pidfile "$SB/pid14" -- "$(BIN)" $(verb_args "$verb") > "$SB/out14" 2>&1 & BG14=$!; BG_PIDS="$BG_PIDS $BG14"
  if [ "$start" = stop ]; then logged "up ${D}0081" && kill -"$sig" "$(cat "$SB/pid14")"; fi
  logged "down ${D}0081" && kill -"$sig" "$(cat "$SB/pid14")"; sleep 0.1; kill -"$sig" "$(cat "$SB/pid14")" 2>/dev/null; sleep 0.2
  rm -f "$TALOS_TEST_HOLD" "$TALOS_TEST_HOLD.up"; wait "$BG14"; rc=$?; out="$(cat "$SB/out14")"
  if [ "$undo" = works ]; then { [ "$rc" = "$want" ] && b_undone && <<<"$out" grep -q 'this agent folder is as it was'; }
  else { [ "$rc" = "$want" ] && [ "$(hash_any "$C")" = "$C0" ] && <<<"$out" grep -q 'undoing it failed too' && ! <<<"$out" grep -q 'this agent folder is as it was'; }; fi \
    && ok "$verb: SIG$sig twice during the undo (started by: $start, the undo $undo): it runs to its end, no further folder, exit $want" || no "$verb: SIG$sig during the undo (started by: $start, the undo $undo)" "$(b_state)"
done <<EOF
folders TERM itself works 143
folders TERM stop fails 4
update INT stop works 130
EOF
while read -r verb when fn; do
  stop_world; out="$(runtty -- python3 "$FX/stop-at.py" "$V/current/talos-kit/scripts/talos-update.py" TERM "$when" "$fn" -- $(verb_args "$verb") 2>&1)"; rc=$?
  { [ "$rc" = 143 ] && b_undone; } && ok "$verb: stopped $when $fn: B is as it was, C had no turn, exit 143" || no "$verb: stopped $when $fn" "$(b_state)"
done <<EOF
folders after reconcile_run
folders after run_migrations
update before undo_reconcile
EOF

fi
if part folders4; then
release_74
reset_world
out="$(runtty -- python3 "$FX/fail-at.py" "$V/current/talos-kit/scripts/talos-update.py" full_from_swap -- update --agent "$A" --source "$SB/src74" 2>&1)"; rc=$?
{ [ "$rc" = 4 ] && <<<"$out" grep -q 'THE ROLLBACK FAILED TOO' && ! <<<"$out" grep -q 'Traceback' && [ -e "$V/update-journal.json" ]; } \
  && ok "update: a disk that is full from the swap on ends as HALF (exit 4), with no traceback and the record of the update kept" || no "update: full disk during the rollback (rc=$rc)" "$(tail -9 <<<"$out")"
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SB/src74" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cur)" = releases/1.7.4-ok ] && [ ! -e "$V/update-journal.json" ]; } \
  && ok "...and the next run, with the disk free, finishes it" || no "update: the run after the full disk did not recover (rc=$rc)" "$(tail -9 <<<"$out")"
from_kit "$SB/kit-src3" "1.7.6-cb" key1 "$SB/src76" --migration "${D}0104:one:baddownb" --check-fail-b; from_kit "$SB/kit-src3" "1.7.7-ok2" key1 "$SB/src77" --migration "${D}0104:one:baddownb"
behind_world
runtty -- "$(BIN)" update --agent "$A" --source "$SB/src76" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" = 4 ] && [ "$(mv_of "$B")" = "$V1" ] && grep -q '^migration=.*0104' "$B/.talos-version"; } \
  && ok "folders: a down that fails after the start check failed leaves .talos-version on the old release, with the migration line kept" || no "folders: marker after a failed down (rc=$rc, marker $(mv_of "$B"))" "$(tail -9 <<<"$out")"
out="$(runtty -- "$(BIN)" update --agent "$B" --dry-run 2>&1)"
<<<"$out" grep -q 'behind' && ok "...so a later run sees that the folder is behind" || no "the folder does not look behind after the failed down" "$out"
runtty -- "$(BIN)" update --agent "$A" --source "$SB/src77" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"; UPS="$(grep -c 'up .*0104' "$TALOS_TEST_LOG")"
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(mv_of "$B")" = 1.7.7-ok2 ] && grep -q '^migration=.*0104' "$B/.talos-version" && [ "$(grep -c 'up .*0104' "$TALOS_TEST_LOG")" = "$UPS" ]; } \
  && ok "...and the next good run ends on the new release without running that migration again" || no "the next good run after a failed down (rc=$rc, marker $(mv_of "$B"))" "$(tail -9 <<<"$out")"

fi
