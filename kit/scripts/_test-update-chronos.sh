#!/usr/bin/env bash
export CHRONOS_TEST_MODE=1 CHRONOS_LAUNCHAGENTS_DIR="$HOME/Library/LaunchAgents" CHRONOS_LAUNCHCTL="$SB/chron-launchctl" CHRONOS_REFRESH_DEADLINE_S=3
CH="$SB/chron"; RC_DIR="$HERE/../../apps/chronos"; RL="$RC_DIR/refresh-live.sh"; CHD="bin lib ui hooks examples"; LIVE="$HOME/.local/share/chronos"
export CH_LOG="$SB/chron-install.log" CH_RC="$SB/chron-rc" CH_HOME="$SB/chron-home" CH_UNLOADED="$SB/chron-unloaded" CH_CFG="$SB/chron-cfg"
printf '#!/bin/bash\n[ "$1" = print ] && [ ! -e "$CH_UNLOADED" ] && exit 0\nexit 1\n' > "$CHRONOS_LAUNCHCTL"; chmod +x "$CHRONOS_LAUNCHCTL"
cat > "$SB/chron-install.stub" <<'STUB'
#!/bin/bash
echo "install $*" >> "$CH_LOG"
[ -e "$CH_HOME/PAUSED" ] && echo "held: $(cat "$CH_HOME/PAUSED")" >> "$CH_LOG"
echo "due: $(CHRONOS_NOW=2026-10-05T09:30 python3 "$(dirname "$0")/bin/chronos" due)" >> "$CH_LOG"
rc="$(cat "$CH_RC" 2>/dev/null || echo 0)"
case "$rc" in 2|10|13) ;; *) for d in bin lib ui hooks examples; do rm -rf "$HOME/.local/share/chronos/$d"; cp -R "$(dirname "$0")/$d" "$HOME/.local/share/chronos/$d"; done ;; esac
exit "$rc"
STUB
CH_SEED="$SB/chron-seed"
mkdir -p "$CH_SEED/apps/chronos"
for d in $CHD; do cp -R "$RC_DIR/$d" "$CH_SEED/apps/chronos/$d"; done
find "$CH_SEED" -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null
( cd "$CH_SEED" && git init -q -b main . && cp "$RL" apps/chronos/refresh-live.sh && cp "$SB/chron-install.stub" apps/chronos/install.sh && echo a > other.txt && git add -A && git commit -q -m base && tar -cf "$SB/chron-seed.tar" . ) || exit 2
chron_world(){ # chron_world CHANGED(1|0) INSTALLED(1|0) [HANG(1)]: a fresh sandbox, the app clone one commit behind origin/main, the live copy as the clone has it now
  reset_world; rm -rf "$CH" "$CH_HOME" "$CH_CFG" "$SB/chron-state"; rm -f "$CH_LOG" "$CH_RC" "$CH_UNLOADED"; mkdir -p "$CH/up" "$SB/chron-state" "$CH_HOME" "$CH_CFG/jobs/morning"
  tar -xf "$SB/chron-seed.tar" -C "$CH/up" || exit 2
  if [ "${3:-}" = 1 ]; then
    printf '#!/bin/bash\nsleep 30\n' > "$CH/up/apps/chronos/bin/chronos"
    ( cd "$CH/up" && git commit -qa --amend --no-edit ) || exit 2
  fi
  git clone -q --no-hardlinks "$CH/up" "$CH/mine" # copied, not hardlinked: a hardlinked local clone broke under gate load (12-02)
  if [ "$2" = 1 ]; then
    mkdir -p "$LIVE" "$HOME/.config/chronos" "$XDG_CONFIG_HOME/talos" "$CHRONOS_LAUNCHAGENTS_DIR"
    for d in $CHD; do cp -R "$CH/mine/apps/chronos/$d" "$LIVE/$d"; done
    printf '<string>%s/bin/chronos-tick.sh</string>\n' "$LIVE" > "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist"; : > "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.ui.plist"
    printf '{"state_dir": "%s", "home_dir": "%s", "jobs_file": "%s/jobs.json", "jobs_dir": "%s/jobs", "logs_dir": "%s/logs"}\n' "$SB/chron-state" "$CH_HOME" "$CH_CFG" "$CH_CFG" "$CH_HOME" > "$HOME/.config/chronos/config.json"
    printf '[{"id": "morning", "name": "Morning", "description": "t", "time": "09:00", "days": "weekdays", "catchup_min": 180, "enabled": true, "in_session": false, "notify": "failure", "once": null, "created": "2026-09-01T00:00:00", "updated": "2026-09-01T00:00:00"}]\n' > "$CH_CFG/jobs.json"; echo hi > "$CH_CFG/jobs/morning/prompt.md"
    printf '%s\n' "$CH/mine/apps/chronos" > "$XDG_CONFIG_HOME/talos/chronos-dir"
  fi
  if [ "$1" = 1 ]; then ( cd "$CH/up" && echo "# v2" >> apps/chronos/lib/chronoslib.py && git commit -qam chronos ); else ( cd "$CH/up" && echo b > other.txt && git commit -qam other ); fi
  ( cd "$CH/mine" && git fetch -q origin main )
}
chron_upd(){ upd --app-repo "$CH/mine" --app-ref origin/main 2>&1; }
installs(){ local n; n="$(grep -c '^install ' "$CH_LOG" 2>/dev/null)"; echo "${n:-0}"; }
live_current(){ for d in $CHD; do diff -rq -x __pycache__ "$CH/mine/apps/chronos/$d" "$LIVE/$d" >/dev/null 2>&1 || return 1; done; }
ownerline(){ <<<"$out" grep -i '^The scheduler '; }
LOGF="$XDG_CONFIG_HOME/talos/chronos-refresh.log"      # where the refresh writes the detail the owner's one line leaves out
LA='The scheduler was updated too.'
LB(){ local w=soon; [ "$1" != "couldn't read its settings" ] || w="on the next update"; printf "The scheduler wasn't updated this time (%s). It'll try again %s." "$1" "$w"; }
LC(){ printf "The scheduler didn't finish updating (%s). Your Talos update is fine. Details: %s." "$1" "$LOGF"; }
if part chronos1; then
chron_world 1 1; due0="$(cd "$CH/mine" && CHRONOS_NOW=2026-10-05T09:30 python3 apps/chronos/bin/chronos due)"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(installs)" = 1 ] && grep -qx 'install --copy --quiet' "$CH_LOG" && [ "$(ownerline)" = "$LA" ] && [ "$(cur)" = "releases/$V2" ] && live_current; } \
  && ok "the live copy differs from the checkout's apps/chronos: its installer runs once (--copy --quiet), the owner reads 'The scheduler was updated too.', the kit updates" || no "a stale live copy was not refreshed once (rc=$rc, installs=$(installs))" "$out"
{ [ -n "$due0" ] && grep -qx 'held: .*' "$CH_LOG" && grep -qx 'due: ' "$CH_LOG" && [ ! -e "$CH_HOME/PAUSED" ]; } \
  && ok "new starts are held while the copy is replaced (a tick asked what is due while the installer ran got nothing; it had '$due0' before), and the hold is gone afterwards" || no "the hold during the refresh (due before: '$due0')" "$(cat "$CH_LOG")"
chron_world 1 1; printf '%s\n' "$SB/somebody-elses/apps/chronos" > "$XDG_CONFIG_HOME/talos/chronos-dir"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(installs)" = 0 ] && [ -z "$(ownerline)" ]; } && ok "a Chronos the kit's record does not name as this checkout's (the owner's own) is left alone" || no "a foreign Chronos was refreshed (rc=$rc)" "$out"
chron_world 1 1; printf '<string>%s/elsewhere/bin/chronos-tick.sh</string>\n' "$SB" > "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(installs)" = 0 ] && [ -z "$(ownerline)" ]; } && ok "a tick that launchd runs from the checkout (not from the copy) is left alone: --copy would move it" || no "a Chronos that runs from the checkout was moved to a copy (rc=$rc)" "$out"
chron_world 1 1; mkdir "$SB/chron-state/claim-morning-2026-10-05-0123456789"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(installs)" = 0 ] && [ "$(ownerline)" = "$(LB 'a job was running')" ] && grep -q "a job was running" "$LOGF" && grep -qF "bash $CH/mine/apps/chronos/install.sh --copy" "$LOGF" && [ ! -e "$CH_HOME/PAUSED" ] && [ "$(cur)" = "releases/$V2" ]; } \
  && ok "a trigger (event) run is a running job: not refreshed, the owner reads one short line, the log holds the reason and the command to run by hand, the hold is lifted, the update succeeds" || no "an event run did not skip the refresh (rc=$rc)" "$out"
rmdir "$SB/chron-state/claim-morning-2026-10-05-0123456789"; SRCX="$SB/srcchr"; publish "1.3.1-chr" key1 "$SRCX" >/dev/null; ( cd "$CH/up" && echo c > other.txt && git commit -qam third ); ( cd "$CH/mine" && git fetch -q origin main )
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRCX" --app-repo "$CH/mine" --app-ref origin/main 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(installs)" = 1 ] && live_current && [ "$(cur)" = "releases/1.3.1-chr" ]; } && ok "the next update, with no apps/chronos change in it, refreshes what the earlier skipped one left" || no "a skipped refresh was not caught up by the next update (rc=$rc)" "$out"
chron_world 1 1; touch "$CH_UNLOADED"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && grep -qx 'install --copy --quiet --no-load' "$CH_LOG" && [ -z "$(ownerline)" ]; } && ok "a scheduler that is not loaded is not loaded by the refresh (--no-load), and no line says it was updated" || no "the refresh did not keep --no-load (rc=$rc)" "$(cat "$CH_LOG" 2>/dev/null)"
chron_world 1 1; echo 14 > "$CH_RC"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(installs)" = 1 ] && [ "$(ownerline)" = "$(LC 'its installer stopped')" ] && grep -q 'exit 14' "$LOGF" && grep -q 'launchctl refused to load it' "$LOGF" && grep -q 'were refreshed' "$LOGF" && grep -qF 'install.sh --copy' "$LOGF" && [ "$(cur)" = "releases/$V2" ]; } \
  && ok "the installer fails after its copy (exit 14): the owner reads one short line with the log's path, the log says the files were refreshed, why, and the command to run by hand; the update is kept" || no "an after-copy failure was reported as not refreshed (rc=$rc)" "$out"
aged(){ python3 -c 'import os, sys, time; t = time.time() - int(sys.argv[2]) * 60; os.utime(sys.argv[1], (t, t))' "$1" "$2"; }
chron_hold(){ CHRONOS_CONFIG="$HOME/.config/chronos/config.json" python3 "$CH/mine/apps/chronos/bin/chronos" hold >/dev/null; }
chron_world 0 1; chron_hold; aged "$CH_HOME/PAUSED" 30; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$CH_HOME/PAUSED" ] && [ "$(installs)" = 0 ] && [ -z "$(ownerline)" ] && grep -q "left paused by an earlier refresh" "$LOGF"; } \
  && ok "a hold left by a refresh that never finished is lifted on the next update even though the copy is current, silently for the owner and written to the log" || no "a stale hold survived an update with a current copy (rc=$rc)" "$out"
chron_world 1 1; printf '{"ui_port": 5151, "workspace": "~/my-ws", "state_dir": "%s", "home_dir": "%s", "jobs_file": "%s/jobs.json", "jobs_dir": "%s/jobs"}\n' "$SB/chron-state" "$CH_HOME" "$CH_CFG" "$CH_CFG" > "$HOME/.config/chronos/config.json"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && grep -qx "install --copy --quiet --workspace $HOME/my-ws --port 5151" "$CH_LOG"; } && ok "a custom port and workspace in the config are passed on to the installer" || no "a custom port or workspace was not kept (rc=$rc)" "$(cat "$CH_LOG" 2>/dev/null)"
chron_world 1 1; echo '{ not json' > "$HOME/.config/chronos/config.json"; out="$(chron_upd)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(installs)" = 0 ] && [ "$(ownerline)" = "$(LB "couldn't read its settings")" ] && grep -q 'refresh-live.sh' "$LOGF" && [ "$(cur)" = "releases/$V2" ]; } \
  && ok "a config that cannot be read: no guess, no refresh, said plainly, the update still succeeds" || no "an unreadable config was guessed at (rc=$rc)" "$out"
fi
