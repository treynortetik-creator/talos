#!/usr/bin/env bash
# test-update-undo.sh: when `talos update` fails, what it replaced in the agent folder goes back (#2199): the owner's own version of a Talos
# file, from the backup that same update made and no other, and the closing line is true. Split from test-update.sh; the same real signed
# bundles, releases and entry point (bin/talos-update on a pty), and everything under one temp directory.
unset PYTHONDONTWRITEBYTECODE      # as test-update.sh: a stray .pyc in a staged release would change its content hash
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="${TALOS_TEST_KIT:-$(cd "$HERE/.." && pwd)}"
. "$HERE/_test-env.sh"
FX="$HERE/fixtures"
D="20261105"      # the day part of the test migrations' ids, as in test-update.sh
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$(<<<"$2" head -12 | cut -c1-240)"; }
SB="$(mktemp -d)" || exit 2
SB="$(cd "$SB" && pwd -P)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'chmod -R u+w "$SB" 2>/dev/null; rm -rf "$SB"' EXIT
command -v ssh-keygen >/dev/null 2>&1 || { echo "  skip test-update-undo.sh: ssh-keygen is not installed (macOS and OpenSSH ship it)"; exit 0; }
REALHOME="$HOME"
export HOME="$SB/h"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
unset CLAUDE_PROJECT_DIR CLAUDE_PLUGIN_ROOT CHRONOS_RUN TALOS_UNATTENDED TALOS_APP_HOME TALOS_KIT_HOME XDG_STATE_HOME XDG_DATA_HOME CLAUDECODE
export XDG_CONFIG_HOME="$HOME/.config" TALOS_VENDOR_DIR="$HOME/.local/share/talos" TALOS_APP_HOME="$HOME/app"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=maintenance.auto GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=gc.auto GIT_CONFIG_VALUE_1=0
export TALOS_TEST_LOG="$SB/test.log" TALOS_TEST_HOLD="$SB/hold"
A="$HOME/agent"; V="$TALOS_VENDOR_DIR/kit"; SRC="$SB/src"
V1="$(tr -d ' \t\r\n' < "$KIT/VERSION")"; V2="1.3.0-test"
BIN(){ echo "$V/current/talos-kit/bin/talos-update"; }

hash_any(){ python3 - "$@" <<'PY'
import hashlib, os, sys
h = hashlib.sha256()
def one(p, rel):
    if os.path.islink(p): h.update(b"L" + rel.encode() + os.readlink(p).encode())
    elif os.path.isfile(p): h.update(b"F" + rel.encode() + oct(os.stat(p).st_mode & 0o777).encode() + open(p, "rb").read())
    else: h.update(b"absent" + rel.encode())
for root in sys.argv[1:]:
    if os.path.islink(root) or not os.path.isdir(root): one(root, root); continue
    for dp, dn, fn in os.walk(root):
        dn.sort()
        for n in sorted(fn + [d for d in dn if os.path.islink(os.path.join(dp, d))]):
            if n == ".lock": continue            # the lock file holds the pid of the last run: not state
            p = os.path.join(dp, n); one(p, os.path.relpath(p, root))
print(h.hexdigest())
PY
}
sha(){ shasum -a 256 "$1" | cut -d' ' -f1; }
marker(){ sed -n "s/^$1=//p" "$A/.talos-version" | head -1; }
cur(){ readlink "$V/current"; }
# Generous: on a loaded machine an update can take minutes, and a timeout here reads as the command failing (exit 124), which a
# test that drops a setup step's output then mistakes for the behaviour it checks.
runtty(){ python3 "$FX/tty-run.py" --timeout "${TALOS_TEST_TTY_TIMEOUT:-300}" "$@"; }
upd(){ runtty -- "$(BIN)" update --agent "$A" --source "$SRC" "$@"; }

python3 "$FX/update-fixture.py" keys "$SB/keys" || { echo "cannot make keys"; exit 2; }
K="$SB/keys"
python3 "$FX/update-fixture.py" make-kit "$KIT" "$SB/kit1" --version "$V1" --allowed "$K/allowed1" || exit 2
publish(){ # publish VERSION KEYNAME OUTDIR [make-kit options...]: a signed bundle of a kit built from the real one
  local v="$1" key="$2" out="$3"; shift 3
  python3 "$FX/update-fixture.py" make-kit "$KIT" "$SB/kit-$v" --version "$v" --allowed "$K/allowed1" "$@" || return 1
  rm -rf "$SB/pub-$v"
  python3 "$SB/kit-$v/scripts/plugin-release.py" build --source "$SB/kit-$v" --vendor "$SB/pub-$v" >/dev/null || return 1
  python3 "$SB/kit-$v/scripts/plugin-release.py" pack --vendor "$SB/pub-$v" --version "$v" --key "$K/$key" --out "$out" >/dev/null
}
publish "$V2" key1 "$SRC" || { echo "cannot publish the test release"; exit 2; }
SRC3="$SB/src3"; publish "1.4.0-bad" key1 "$SRC3" --check-fail || { echo "cannot publish the bad release"; exit 2; }
HOME_PRISTINE="$SB/pristine.tar"
bash "$SB/kit1/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || { echo "kit1 install.sh failed"; exit 2; }
mkdir -p "$TALOS_APP_HOME"
tar --format=pax -cf "$HOME_PRISTINE" -C "$HOME" . || exit 2
settle_sandbox(){
  local i p
  for i in $(seq 1 150); do pgrep -f -- "$SB/" >/dev/null || return 0; sleep 0.1; done
  for p in $(pgrep -f -- "$SB/"); do kill "$p" 2>/dev/null; done
  for i in $(seq 1 20); do pgrep -f -- "$SB/" >/dev/null || break; sleep 0.1; done
}
reset_world(){
  local i
  settle_sandbox
  for i in 1 2 3 4 5; do
    chmod -R u+w "$HOME" 2>/dev/null; rm -rf "$HOME" 2>/dev/null
    [ -e "$HOME" ] || break
    sleep 0.2 # timing-ok: a pause between five tries at removing the folder, not a wait for a result
  done
  [ -e "$HOME" ] && { echo "reset_world: $HOME could not be removed" >&2; ls -laR "$HOME" 2>&1 | head -20 >&2; exit 2; }
  mkdir -p "$HOME" && tar -xpf "$HOME_PRISTINE" -C "$HOME" || { echo "reset_world: copying the pristine home failed" >&2; exit 2; }
  : > "$TALOS_TEST_LOG"; rm -f "$TALOS_TEST_HOLD"
}

RULE="$A/.claude/rules/talos-defaults.md"; WR="wiki/README.md"; WN="wiki/examples/brand-new.md"; CLAIM='your files are as they were'
AF="$(ls "$KIT/wiki/examples" | grep '\.md$' | head -1)"; AF="wiki/examples/$AF"
SRC15="$SB/src15"; publish "1.4.5-badf" key1 "$SRC15" --check-fail --hook "UserPromptSubmit||f-guard.py" --agent-file .claude/rules/talos-defaults.md --agent-file "$WR" --agent-file "$AF" --agent-file "$WN" >/dev/null || no "setup: the bad release was not published"
UPD15(){ runtty -- "$(BIN)" update --agent "$A" --source "$SRC15" 2>&1; }
edit_rule(){ printf '\n- OWNER RULE: never message Acme on a Sunday\n' >> "$RULE"; chmod 600 "$RULE"; }
state15(){ hash_any "$RULE" "$A/$WR" "$A/$AF" "$A/wiki/_privacy-and-sharing.md"; }       # content and mode
reset_world; edit_rule; S15="$(state15)"; out="$(UPD15)"; rc=$?
{ [ "$rc" = 1 ] && [ "$(cur)" = "releases/$V1" ] && [ "$(state15)" = "$S15" ] && grep -q 'OWNER RULE' "$RULE"; } && ok "#2199: after a rolled back update the owner's edited rule file is back (bytes and mode), and the files they had not edited are the old release's again" || no "#2199: a rolled back update lost the owner's edit (rc=$rc)" "$out"
grep -q 'OWNER RULE' "$RULE.bak-update-1.4.5-badf" && ok "#2199: the backup is still there too" || no "#2199: the backup is gone"
{ <<<"$out" grep -q "$CLAIM, except:" && <<<"$out" grep -q "$WN: it was not in your folder before" && [ "$(<<<"$out" grep -A9 "$CLAIM" | grep -c 'wiki\|rules')" = 1 ]; } && ok "#2199: the closing line names the one file that is not as it was (one the new release added), and only that" || no "#2199: the closing line is not the truth" "$(<<<"$out" tail -5)"
reset_world; edit_rule; S15="$(state15)"; out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC3" 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && [ "$(state15)" = "$S15" ] && <<<"$out" grep -q "$CLAIM\."; } && ok "#2199: with nothing left over, 'your files are as they were' stands alone, and it is true" || no "#2199: plain claim (rc=$rc)" "$(<<<"$out" tail -5)"

# an older backup under the same name is another run's: it never goes back
reset_world; printf 'STALE from another run\n' > "$RULE.bak-update-1.4.5-badf"; printf 'STALE too\n' > "$A/$WR.bak-update-1.4.5-badf"; edit_rule; S15="$(state15)"; out="$(UPD15)"; rc=$?
{ [ "$rc" = 1 ] && [ "$(state15)" = "$S15" ] && grep -q 'STALE from' "$RULE.bak-update-1.4.5-badf" && grep -q 'OWNER RULE' "$RULE.bak-update-1.4.5-badf-2"; } && ok "#2199: backups an earlier run left are not put back; only the one this run made is" || no "#2199: an earlier run's backup was used (rc=$rc)" "$out"

# the owner already had the new release's text, or had removed a file
reset_world; cp "$SB/kit-1.4.5-badf/$WR" "$A/$WR"; chmod 644 "$A/$WR"; rm -f "$A/$AF"; S15="$(sha "$A/$WR")"; out="$(UPD15)"; rc=$?
{ [ "$rc" = 1 ] && [ "$(sha "$A/$WR")" = "$S15" ] && <<<"$out" grep -q "$AF: it was not in your folder before"; } && ok "#2199: a file that already read like the new release is left as it was; one the owner had removed is named" || no "#2199: same/absent files (rc=$rc)" "$out"

# killed after the files were copied: the update's record outlives the run, for `talos update` and for `talos rollback`
for HOW in update rollback; do
  reset_world; edit_rule; S15="$(state15)"; out="$(TALOS_UPDATE_DIE_AT=reconcile UPD15)"; rc=$?
  { [ "$rc" = 137 ] && ! grep -q 'OWNER RULE' "$RULE"; } || no "#2199 setup: not killed after the files step (rc=$rc)" "$out"
  if [ "$HOW" = update ]; then out="$(UPD15)"; else out="$(runtty -- "$(BIN)" rollback --agent "$A" 2>&1)"; fi
  { [ "$(cur)" = "releases/$V1" ] && [ "$(state15)" = "$S15" ] && [ ! -e "$RULE.bak-update-1.4.5-badf-2" ]; } && ok "#2199: killed half way, then talos $HOW: the owner's version is back" || no "#2199: killed, then talos $HOW lost the edit" "$out"
done
<<<"$out" grep -q "not as it was: $WN" && ok "#2199: talos rollback of a half-done update names what is not as it was" || no "#2199: rollback did not name the left-over file" "$out"

# edited again between the kill and the undo: what was there before the update goes back, and the later words are kept and named
reset_world; edit_rule; S15="$(state15)"; TALOS_UPDATE_DIE_AT=reconcile UPD15 >/dev/null; echo 'LATER WORDS' >> "$RULE"; out="$(UPD15)"
{ [ "$(state15)" = "$S15" ] && grep -q 'LATER WORDS' "$RULE.bak-update-1.4.5-badf-2" && <<<"$out" grep -q 'talos-defaults.md: you changed it while the update was running; that version is kept as talos-defaults.md.bak-update-1.4.5-badf-2'; } && ok "#2199: words written while the update was half done are kept and named" || no "#2199: later words lost or not named" "$out"

# the kept copy was changed, or replaced by a link, before the undo: it is not trusted, and the update does not claim the file is as it was
for HOW in changed link; do
  reset_world; edit_rule; TALOS_UPDATE_DIE_AT=reconcile UPD15 >/dev/null
  if [ "$HOW" = changed ]; then echo x >> "$RULE.bak-update-1.4.5-badf"; else mv "$RULE.bak-update-1.4.5-badf" "$SB/moved-bak"; ln -s "$SB/moved-bak" "$RULE.bak-update-1.4.5-badf"; fi
  out="$(UPD15)"
  { ! grep -q 'OWNER RULE' "$RULE" && [ "$(sha "$RULE")" = "$(sha "$V/current/talos-kit/agent-files/.claude/rules/talos-defaults.md")" ] && <<<"$out" grep -q 'talos-defaults.md: your version could not be put back'; } && ok "#2199: a backup that is $HOW is not put back, and the closing line says so" || no "#2199: backup $HOW" "$out"
done

# a journal an older updater wrote has no record: no claim is made about edited files
reset_world; edit_rule; TALOS_UPDATE_DIE_AT=reconcile UPD15 >/dev/null
python3 -c 'import json,sys; p=sys.argv[1]; j=json.load(open(p)); del j["files"]; json.dump(j,open(p,"w"))' "$V/update-journal.json"; out="$(UPD15)"
{ [ "$(cur)" = "releases/$V1" ] && ! <<<"$out" grep -q "$CLAIM\." && <<<"$out" grep -q 'an older updater started this update'; } && ok "#2199: an update an older updater started is undone without claiming the edits are back" || no "#2199: journal without a record" "$out"

# a good update, then talos rollback: another run's backups stay backups
reset_world; edit_rule; upd >/dev/null 2>&1; out="$(runtty -- "$(BIN)" rollback --agent "$A" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && ! grep -q 'OWNER RULE' "$RULE" && grep -q 'OWNER RULE' "$RULE.bak-update-$V2"; } && ok "#2199: talos rollback after a good update does not put that update's backup back" || no "#2199: a later rollback used an earlier run's backup (rc=$rc)" "$out"

# the same promise when an agent another one left behind is brought up to date (B fails, A did not)
reset_world; B="$HOME/agentB"; bash "$SB/kit1/install.sh" --agent-dir "$B" --no-chronos >/dev/null 2>&1; SRC16="$SB/src16"
publish "1.6.5-fb" key1 "$SRC16" --migration "${D}0080:one:failupb" --hook "UserPromptSubmit||g-guard.py" --agent-file .claude/rules/talos-defaults.md --agent-file "$WR" >/dev/null
runtty -- "$(BIN)" update --agent "$A" --source "$SRC16" >/dev/null 2>&1; [ "$(cur)" = "releases/1.6.5-fb" ] || no "#2199 setup: A's update did not finish"
printf '\n- OWNER RULE of B\n' >> "$B/.claude/rules/talos-defaults.md"; S16="$(hash_any "$B/.claude/rules/talos-defaults.md" "$B/$WR" "$B/.claude/settings.json" "$B/.talos-version")"
out="$(runtty -- "$(BIN)" update --agent "$B" --source "$SRC16" 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'this agent folder is as it was;' && [ "$(hash_any "$B/.claude/rules/talos-defaults.md" "$B/$WR" "$B/.claude/settings.json" "$B/.talos-version")" = "$S16" ]; } && ok "#2199: a catch-up that fails puts back the edited rule file, the other Talos files and the hook list, so 'this agent folder is as it was' is true" || no "#2199: a failed catch-up left the folder changed (rc=$rc)" "$out"

export HOME="$REALHOME"
echo "  update-undo: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
