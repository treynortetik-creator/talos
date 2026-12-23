#!/usr/bin/env bash
# The agent-folder cases of test-update.sh: `talos-update folders`, and a stop by signal while a folder left behind is brought along. Not run alone:
# test-update.sh sources it (it needs that file's sandbox, fixtures and helpers).
# `talos-update folders` (what the Mac app's self-update runs after it moved `current`): every known folder that is behind, and only those
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1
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
# which copies are the owner's: B's marker says $V1 while its wiki/README.md is another release's (a failed or half undone update leaves that). Only bytes
# that no installed release has are kept as a backup.
cp -R "$KIT" "$SB/kit-src2"; echo "Words of a later release." >> "$SB/kit-src2/wiki/README.md"
KIT_WAS="$KIT"; KIT="$SB/kit-src2"; publish "1.3.5-w" key1 "$SB/srcw" >/dev/null; echo "Words of the last one." >> "$SB/kit-src2/wiki/README.md"; publish "1.3.6-w" key1 "$SB/srcw2" >/dev/null; KIT="$KIT_WAS"
for how in left edited gone; do
  reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
  runtty -- "$(BIN)" update --agent "$A" --source "$SB/srcw" >/dev/null 2>&1; runtty -- "$(BIN)" update --agent "$A" --source "$SB/srcw2" >/dev/null 2>&1
  [ "$(cur)" = releases/1.3.6-w ] && [ "$(mv_of "$B")" = "$V1" ] || no "setup of the $how case: current $(cur), B on $(mv_of "$B")"
  cp "$V/releases/1.3.5-w/talos-kit/agent-files/wiki/README.md" "$B/wiki/README.md"
  case "$how" in
    edited) echo "# owner edit" >> "$B/wiki/README.md" ;;
    gone) chmod -R u+w "$V/releases/$V1"; rm -rf "$V/releases/$V1" ;;      # the release the marker names is not installed any more
  esac
  out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?; baks="$(cd "$B" && find . -name '*.md.bak-*')"
  case "$how" in edited) want=./wiki/README.md.bak-update-1.3.6-w ;; *) want="" ;; esac
  { [ "$rc" = 0 ] && [ "$(mv_of "$B")" = 1.3.6-w ] && [ "$baks" = "$want" ] && grep -q '^Words of the last one' "$B/wiki/README.md" && { [ "$how" != edited ] || grep -q '^# owner edit' "$B/$want"; }; } \
    && ok "folders: another installed release's copy ($how) is backed up only when it was edited" || no "folders: $how case (rc=$rc), backups: $baks" "$out"
done
# one run is waiting (killed mid-way), or another holds the lock, or no terminal and a kit folder of the caller's choice: nothing is changed
reset_world; TALOS_UPDATE_DIE_AT=migrate runtty -- "$(BIN)" update --agent "$A" --source "$SRC" >/dev/null 2>&1; W14="$(hash_any "$V" "$A")"
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q "talos update --agent '$A'" && [ "$(hash_any "$V" "$A")" = "$W14" ]; } && ok "folders: with an interrupted update waiting nothing is changed, and it says how to finish it" || no "folders ran over an interrupted update (rc=$rc)" "$out"
reset_world; out="$("$(BIN)" folders --vendor "$V" </dev/null 2>&1)"; rc=$?
{ [ "$rc" = 2 ] && <<<"$out" grep -q 'needs you at a terminal'; } && ok "folders: without a terminal the kit folder can not be chosen (exit 2), as for update" || no "folders took a chosen kit folder (rc=$rc)" "$out"

# a stop while a folder is brought along, by `folders` and by `update` (B is behind, C after it): B's undo always runs to its end, whatever the signal
# and wherever it lands, the run ends there (C has no turn), and the exit is 128 + the signal
reset_world; B="$HOME/agentB"; C="$HOME/agentC"
for a in "$B" "$C"; do bash "$SB/kit1/install.sh" --agent-dir "$a" --no-chronos >/dev/null 2>&1; done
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
# <verb> <signal> <what starts the undo: the migration fails by itself, or a first stop> <the undo itself: works or fails>
while read -r verb sig start undo want; do
  stop_world; touch "$TALOS_TEST_HOLD"; [ "$start" = itself ] || touch "$TALOS_TEST_HOLD.up"; [ "$undo" = works ] || touch "$TALOS_TEST_HOLD.bad"; rm -f "$SB/pid14"
  runtty --pidfile "$SB/pid14" -- "$(BIN)" $(verb_args "$verb") > "$SB/out14" 2>&1 & BG14=$!; BG_PIDS="$BG_PIDS $BG14"
  if [ "$start" = stop ]; then logged "up ${D}0081" && kill -"$sig" "$(cat "$SB/pid14")"; fi
  logged "down ${D}0081" && kill -"$sig" "$(cat "$SB/pid14")"; sleep 0.5; kill -"$sig" "$(cat "$SB/pid14")" 2>/dev/null; sleep 0.2
  rm -f "$TALOS_TEST_HOLD" "$TALOS_TEST_HOLD.up"; wait "$BG14"; rc=$?; out="$(cat "$SB/out14")"
  if [ "$undo" = works ]; then { [ "$rc" = "$want" ] && b_undone && <<<"$out" grep -q 'this agent folder is as it was'; }
  else { [ "$rc" = "$want" ] && [ "$(hash_any "$C")" = "$C0" ] && <<<"$out" grep -q 'undoing it failed too' && ! <<<"$out" grep -q 'this agent folder is as it was'; }; fi \
    && ok "$verb: SIG$sig twice during the undo (started by: $start, the undo $undo): it runs to its end, no further folder, exit $want" || no "$verb: SIG$sig during the undo (started by: $start, the undo $undo)" "$(b_state)"
done <<EOF
folders TERM itself works 143
folders INT itself works 130
folders HUP itself works 129
folders TERM stop works 143
folders TERM itself fails 4
folders TERM stop fails 4
update TERM itself works 143
update INT stop works 130
EOF
# the same at every other point, with no timing: the signal is sent from inside, just before and just after each step of the work and of its undo
while read -r verb when fn; do
  stop_world; out="$(runtty -- python3 "$FX/stop-at.py" "$V/current/talos-kit/scripts/talos-update.py" TERM "$when" "$fn" -- $(verb_args "$verb") 2>&1)"; rc=$?
  { [ "$rc" = 143 ] && b_undone; } && ok "$verb: stopped $when $fn: B is as it was, C had no turn, exit 143" || no "$verb: stopped $when $fn" "$(b_state)"
done <<EOF
folders before agent_lag
folders after agent_lag
folders before sync_agent_files
folders after reconcile_run
folders before migrate_run
folders after migrate_run
folders after run_migrations
folders before undo_failed_migration
folders after undo_failed_migration
folders before undo_reconcile
folders before write_settings
folders after undo_reconcile
update before sync_agent_files
update after run_migrations
update before undo_reconcile
EOF

# a write that fails during the undo (a full disk) is HALF (exit 4), and the Talos files still go back: nothing the owner has is left half new
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
cp -R "$KIT" "$SB/kit-src3"; echo "Words of the full-disk release." >> "$SB/kit-src3/wiki/README.md"
KIT_WAS="$KIT"; KIT="$SB/kit-src3"; publish "1.7.1-io" key1 "$SB/src71" --migration "${D}0090:one:plain" --migration "${D}0091:two:failupb" --hook "UserPromptSubmit||new-guard.py" >/dev/null; KIT="$KIT_WAS"
runtty -- "$(BIN)" update --agent "$A" --source "$SB/src71" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"
settle_sandbox; tar --format=pax -cf "$SB/io.tar" -C "$HOME" .
for what in write_settings undo_marker; do
  settle_sandbox; chmod -R u+w "$HOME"; rm -rf "$HOME"; mkdir -p "$HOME"; tar -xpf "$SB/io.tar" -C "$HOME"; : > "$TALOS_TEST_LOG"
  R0="$(hash_any "$B/wiki/README.md")"
  out="$(runtty -- python3 "$FX/fail-at.py" "$V/current/talos-kit/scripts/talos-update.py" "$what" -- folders 2>&1)"; rc=$?
  { [ "$rc" = 4 ] && <<<"$out" grep -q 'undoing it failed too' && ! <<<"$out" grep -q 'this agent folder is as it was' && [ "$(hash_any "$B/wiki/README.md")" = "$R0" ]; } \
    && ok "folders: $what fails during the undo: exit 4, the Talos files are still put back, and it does not claim the folder is as it was" || no "folders: $what failed during the undo (rc=$rc)" "$(tail -9 <<<"$out")"
done

# a failed update puts back the exact copy that was there. The owner had put wiki/README.md back to the text of another installed release
# (1.3.5-w): it is not an edit, so no backup is made, and the undo must not leave the failed release's text, or the marker release's, in its place
KIT_WAS="$KIT"; KIT="$SB/kit-src2"; echo "Words of the failing release." >> "$KIT/wiki/README.md"
publish "1.3.7-f" key1 "$SB/srcf" --migration "${D}0095:one:plain" --migration "${D}0096:two:failupb" >/dev/null; KIT="$KIT_WAS"
for how in installed gone; do
  reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
  runtty -- "$(BIN)" update --agent "$A" --source "$SB/srcw" >/dev/null 2>&1; runtty -- "$(BIN)" update --agent "$A" --source "$SB/srcf" >/dev/null 2>&1
  [ "$(cur)" = releases/1.3.7-f ] && [ "$(mv_of "$B")" = "$V1" ] || no "setup of the put-back case ($how): current $(cur), B on $(mv_of "$B")"
  cp "$V/releases/1.3.5-w/talos-kit/agent-files/wiki/README.md" "$B/wiki/README.md"
  [ "$how" = installed ] || { chmod -R u+w "$V/releases/$V1"; rm -rf "$V/releases/$V1"; }      # the release the marker names is not installed any more
  R0="$(hash_any "$B/wiki/README.md")"; out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
  { [ "$rc" != 0 ] && [ "$(hash_any "$B/wiki/README.md")" = "$R0" ] && [ -z "$(cd "$B" && find . -name '*.md.bak-*')" ] && [ "$(mv_of "$B")" = "$V1" ]; } \
    && ok "folders: a failed update puts back another installed release's copy of a file exactly ($how marker release)" || no "folders: put-back case ($how) (rc=$rc), backups: $(cd "$B" && find . -name '*.md.bak-*')" "$(tail -9 <<<"$out")"
done

# a run killed for good (kill -9) after it had kept the owner's edited file as <file>.bak-update-<version>: the next run fails the same way. The edit is only in that
# backup, so the closing line must name it and must not say the folder is as it was
settle_sandbox; chmod -R u+w "$HOME"; rm -rf "$HOME"; mkdir -p "$HOME"; tar -xpf "$SB/io.tar" -C "$HOME"; : > "$TALOS_TEST_LOG"; B="$HOME/agentB"
echo "# owner edit" >> "$B/wiki/README.md"
TALOS_UPDATE_DIE_AT=migrate-after-1 runtty -- "$(BIN)" folders >/dev/null 2>&1
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && grep -q '^# owner edit' "$B/wiki/README.md.bak-update-1.7.1-io" && <<<"$out" grep -q 'README.md.bak-update-1.7.1-io' && ! <<<"$out" grep -q 'this agent folder is as it was'; } \
  && ok "folders: after a run that was killed, the next failing one names the backup that holds the owner's edit and does not claim the folder is as it was" || no "folders: the backup of an earlier killed run is not named (rc=$rc)" "$(tail -9 <<<"$out")"

# a folder update that fails twice in a row: the first run undid itself properly (the owner's text is back in the file, and its backup holds the same text),
# so the second must not say that a version of the owner's is "not in the file"; another version's backup (the name goes on after this version) is not named
settle_sandbox; chmod -R u+w "$HOME"; rm -rf "$HOME"; mkdir -p "$HOME"; tar -xpf "$SB/io.tar" -C "$HOME"; : > "$TALOS_TEST_LOG"; B="$HOME/agentB"
echo "# owner edit" >> "$B/wiki/README.md"; echo "text of another version" > "$B/wiki/README.md.bak-update-1.7.1-io-beta"
runtty -- "$(BIN)" folders >/dev/null 2>&1
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && grep -q '^# owner edit' "$B/wiki/README.md" && ! <<<"$out" grep -q 'earlier run of this update' && ! <<<"$out" grep -q 'io-beta' && <<<"$out" grep -q 'this agent folder is as it was'; } \
  && ok "folders: a second failing run does not call a backup of the very text in the file 'not in the file', and names no other version's backup" || no "folders: second failing run (rc=$rc)" "$(tail -9 <<<"$out")"

# the undo cannot write .talos-version but every other step works, after the update had written the new release's name into it (its start check failed):
# the folder has the old files under a marker that names the new release, so no later run would see it is behind. Exit 4, and the line says what to do
KIT_WAS="$KIT"; KIT="$SB/kit-src3"; publish "1.7.2-ck" key1 "$SB/src72" --check-fail-b --hook "UserPromptSubmit||new-guard.py" >/dev/null; KIT="$KIT_WAS"
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
runtty -- "$(BIN)" update --agent "$A" --source "$SB/src72" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"
R0="$(hash_any "$B/wiki/README.md")"
out="$(runtty -- python3 "$FX/fail-at.py" "$V/current/talos-kit/scripts/talos-update.py" undo_marker -- folders 2>&1)"; rc=$?
{ [ "$rc" = 4 ] && [ "$(mv_of "$B")" = 1.7.2-ck ] && [ "$(hash_any "$B/wiki/README.md")" = "$R0" ] && <<<"$out" grep -q "version=$V1" && <<<"$out" grep -q '1.7.2-ck'; } \
  && ok "folders: the undo's marker write fails while the others work: exit 4, the files are back, and the line says which version= to put in .talos-version" || no "folders: only the undo's marker write failed (rc=$rc, marker $(mv_of "$B"))" "$(tail -9 <<<"$out")"
sed -i.bak "s/^version=.*/version=$V1/" "$B/.talos-version"; rm -f "$B/.talos-version.bak"
out="$(runtty -- "$(BIN)" update --agent "$B" --dry-run 2>&1)"
<<<"$out" grep -q 'behind' && ok "...and with that line put in, talos update --agent sees the folder is behind" || no "the advice does not make the folder look behind" "$out"

# the undo of a file that matched another installed release when the update began: that release is gone (or its copy changed) by the time of the undo.
# It says so in those words and leaves the file as it is; and a file that already is what it was before is no problem at all
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
runtty -- "$(BIN)" update --agent "$A" --source "$SB/srcw" >/dev/null 2>&1; runtty -- "$(BIN)" update --agent "$A" --source "$SB/srcf" >/dev/null 2>&1
cp "$V/releases/1.3.5-w/talos-kit/agent-files/wiki/README.md" "$B/wiki/README.md"
out="$(runtty -- python3 "$FX/fail-at.py" "$V/current/talos-kit/scripts/talos-update.py" drop_release:1.3.5-w -- folders 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'that copy is missing or has changed' && <<<"$out" grep -q 'left as it is now' && ! <<<"$out" grep -q 'no longer installed'; } \
  && ok "folders: a copy of another release that is gone at the undo is said to be missing, and the file is left as it is" || no "folders: the vanished release's copy is not told right (rc=$rc)" "$(tail -9 <<<"$out")"
python3 -I - "$V/current/talos-kit/scripts" "$SB" <<'PY' && ok "a file that is already what it was before the update needs no copy of that release" || no "an unchanged file was reported (restore_agent_files)"
import hashlib, os, sys, tempfile
sys.path.insert(0, sys.argv[1])
import _update_files as uf
t = tempfile.mkdtemp(dir=sys.argv[2])
agent, new_rel, old_rel = [os.path.join(t, n) for n in ("agent", "releases/2.0/talos-kit", "releases/1.0/talos-kit")]
for d in (agent + "/wiki", new_rel + "/agent-files/wiki", old_rel + "/agent-files/wiki"):
    os.makedirs(d)
open(agent + "/wiki/README.md", "w").write("text of 1.5\n")
open(new_rel + "/agent-files/wiki/README.md", "w").write("text of 2.0\n")
open(old_rel + "/agent-files/wiki/README.md", "w").write("text of 1.0\n")
rec = {"wiki/README.md": {"was": "release", "from": "1.5", "sha256": hashlib.sha256(b"text of 1.5\n").hexdigest()}}
left = uf.restore_agent_files(agent, new_rel, old_rel, rec, "t")
sys.exit(0 if left == [] and open(agent + "/wiki/README.md").read() == "text of 1.5\n" else 1)
PY

# one undo step fails (the settings.json write) while another reports a file that could not be put back: the message names both
KIT_WAS="$KIT"; KIT="$SB/kit-src2"; publish "1.3.8-h" key1 "$SB/srch" --migration "${D}0097:one:plain" --migration "${D}0098:two:failupb" --hook "UserPromptSubmit||new-guard.py" >/dev/null; KIT="$KIT_WAS"
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
runtty -- "$(BIN)" update --agent "$A" --source "$SB/srcw" >/dev/null 2>&1; runtty -- "$(BIN)" update --agent "$A" --source "$SB/srch" >/dev/null 2>&1
cp "$V/releases/1.3.5-w/talos-kit/agent-files/wiki/README.md" "$B/wiki/README.md"
out="$(runtty -- python3 "$FX/fail-at.py" "$V/current/talos-kit/scripts/talos-update.py" write_settings,drop_release:1.3.5-w -- folders 2>&1)"; rc=$?
{ [ "$rc" = 4 ] && <<<"$out" grep -q 'undoing it failed too: .*settings.json' && <<<"$out" grep -q 'that copy is missing or has changed'; } \
  && ok "folders: when one undo step fails, the message also carries what another step could not put back" || no "folders: the lines of the other steps are dropped (rc=$rc)" "$(tail -9 <<<"$out")"

# the disk is full from the swap of an update on: the rollback cannot write anything either. Exit 4 (HALF), no traceback, the record of the update stays,
# and the next run, with the disk free again, finishes the update
KIT_WAS="$KIT"; KIT="$SB/kit-src3"; publish "1.7.4-ok" key1 "$SB/src74" --migration "${D}0100:one:plain" --migration "${D}0101:two:plain" >/dev/null; KIT="$KIT_WAS"
reset_world
out="$(runtty -- python3 "$FX/fail-at.py" "$V/current/talos-kit/scripts/talos-update.py" full_from_swap -- update --agent "$A" --source "$SB/src74" 2>&1)"; rc=$?
{ [ "$rc" = 4 ] && <<<"$out" grep -q 'THE ROLLBACK FAILED TOO' && ! <<<"$out" grep -q 'Traceback' && [ -e "$V/update-journal.json" ]; } \
  && ok "update: a disk that is full from the swap on ends as HALF (exit 4), with no traceback and the record of the update kept" || no "update: full disk during the rollback (rc=$rc)" "$(tail -9 <<<"$out")"
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SB/src74" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cur)" = releases/1.7.4-ok ] && [ ! -e "$V/update-journal.json" ]; } \
  && ok "...and the next run, with the disk free, finishes it" || no "update: the run after the full disk did not recover (rc=$rc)" "$(tail -9 <<<"$out")"

# a migration's down fails while a folder is brought along (HALF): the Talos files still go back, and the closing lines name the backup of the owner's edit
KIT_WAS="$KIT"; KIT="$SB/kit-src3"; publish "1.7.5-bd" key1 "$SB/src75" --migration "${D}0102:one:baddownb" --migration "${D}0103:two:failupb" >/dev/null; KIT="$KIT_WAS"
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
runtty -- "$(BIN)" update --agent "$A" --source "$SB/src75" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"
echo "# owner edit" >> "$B/wiki/README.md"
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" = 4 ] && grep -q '^# owner edit' "$B/wiki/README.md" && <<<"$out" grep -q 'README.md.bak-update-1.7.5-bd' && ! <<<"$out" grep -q 'not as it was: .*your version is kept as'; } \
  && ok "folders: a migration's down that fails (HALF) still puts the owner's text back, and the lines name its backup" || no "folders: down failed, files not put back or backup not named (rc=$rc)" "$(tail -9 <<<"$out")"

# a run that was killed, then one that succeeds: the owner's edit is only in the backup, and the good run says so in a line
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
runtty -- "$(BIN)" update --agent "$A" --source "$SB/src74" >/dev/null 2>&1; rm -f "$TALOS_APP_HOME/agent-request.json"
echo "# owner edit" >> "$B/wiki/README.md"
TALOS_UPDATE_DIE_AT=migrate-after-1 runtty -- "$(BIN)" folders >/dev/null 2>&1
out="$(runtty -- "$(BIN)" folders 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(mv_of "$B")" = 1.7.4-ok ] && grep -q '^# owner edit' "$B/wiki/README.md.bak-update-1.7.4-ok" && <<<"$out" grep -q 'README.md.bak-update-1.7.4-ok'; } \
  && ok "folders: a run that succeeds after a killed one says that the owner's edit is kept in its backup" || no "folders: success after a killed run does not name the backup (rc=$rc)" "$(tail -9 <<<"$out")"

# the start check fails after every migration is done, then the down of a finished migration fails before it undid anything (HALF): the Talos files are
# back, so .talos-version must name the old release again (or no later run sees the folder is behind) and keep its migration line (the migration is still
# applied, and the next good run must not run it again)
KIT_WAS="$KIT"; KIT="$SB/kit-src3"; publish "1.7.6-cb" key1 "$SB/src76" --migration "${D}0104:one:baddownb" --check-fail-b >/dev/null; publish "1.7.7-ok2" key1 "$SB/src77" --migration "${D}0104:one:baddownb" >/dev/null; KIT="$KIT_WAS"
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; mkdir -p "$TALOS_APP_HOME/last-good/2"; printf '{"agent_dir":"%s"}' "$B" > "$TALOS_APP_HOME/last-good/2/meta.json"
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

# a journal update that was killed and then finishes: the owner's edit is only in its backup, and the last lines say so
reset_world; echo "# owner edit" >> "$A/wiki/README.md"
TALOS_UPDATE_DIE_AT=migrate runtty -- "$(BIN)" update --agent "$A" --source "$SB/src74" >/dev/null 2>&1
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SB/src74" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cur)" = releases/1.7.4-ok ] && <<<"$out" grep -q 'an earlier version of yours is also kept as README.md.bak-update-1.7.4-ok'; } \
  && ok "update: a killed update that finishes names the backup that holds the owner's edit" || no "update: finished after a kill, backup not named (rc=$rc)" "$(tail -9 <<<"$out")"
