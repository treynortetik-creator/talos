#!/usr/bin/env bash
unset PYTHONDONTWRITEBYTECODE      # as test-update.sh: a stray .pyc in a staged release would change its content hash
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="${TALOS_TEST_KIT:-$(cd "$HERE/.." && pwd)}"
. "$HERE/_test-env.sh"
FX="$HERE/fixtures"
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
cur(){ readlink "$V/current"; }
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

RULE="$A/.claude/rules/talos-defaults.md"; WR="wiki/README.md"; WN="wiki/examples/brand-new.md"
AF="$(ls "$KIT/wiki/examples" | grep '\.md$' | head -1)"; AF="wiki/examples/$AF"
SRC15="$SB/src15"; publish "1.4.5-badf" key1 "$SRC15" --check-fail --hook "UserPromptSubmit||f-guard.py" --agent-file .claude/rules/talos-defaults.md --agent-file "$WR" --agent-file "$AF" --agent-file "$WN" >/dev/null || no "setup: the bad release was not published"
UPD15(){ runtty -- "$(BIN)" update --agent "$A" --source "$SRC15" 2>&1; }
edit_rule(){ printf '\n- OWNER RULE: never message Acme on a Sunday\n' >> "$RULE"; chmod 600 "$RULE"; }
state15(){ hash_any "$RULE" "$A/$WR" "$A/$AF" "$A/wiki/_privacy-and-sharing.md"; }       # content and mode
reset_world; edit_rule; S15="$(state15)"; out="$(UPD15)"; rc=$?
{ [ "$rc" = 1 ] && [ "$(cur)" = "releases/$V1" ] && [ "$(state15)" = "$S15" ] && grep -q 'OWNER RULE' "$RULE"; } && ok "#2199: after a rolled back update the owner's edited rule file is back (bytes and mode), and the files they had not edited are the old release's again" || no "#2199: a rolled back update lost the owner's edit (rc=$rc)" "$out"
grep -q 'OWNER RULE' "$RULE.bak-update-1.4.5-badf" && ok "#2199: the backup is still there too" || no "#2199: the backup is gone"
# an older backup under the same name is another run's: it never goes back
reset_world; printf 'STALE from another run\n' > "$RULE.bak-update-1.4.5-badf"; printf 'STALE too\n' > "$A/$WR.bak-update-1.4.5-badf"; edit_rule; S15="$(state15)"; out="$(UPD15)"; rc=$?
{ [ "$rc" = 1 ] && [ "$(state15)" = "$S15" ] && grep -q 'STALE from' "$RULE.bak-update-1.4.5-badf" && grep -q 'OWNER RULE' "$RULE.bak-update-1.4.5-badf-2"; } && ok "#2199: backups an earlier run left are not put back; only the one this run made is" || no "#2199: an earlier run's backup was used (rc=$rc)" "$out"
reset_world; edit_rule; S15="$(state15)"; TALOS_UPDATE_DIE_AT=reconcile UPD15 >/dev/null; echo 'LATER WORDS' >> "$RULE"; out="$(UPD15)"
{ [ "$(state15)" = "$S15" ] && grep -q 'LATER WORDS' "$RULE.bak-update-1.4.5-badf-2" && <<<"$out" grep -q 'talos-defaults.md: you changed it while the update was running; that version is kept as talos-defaults.md.bak-update-1.4.5-badf-2'; } && ok "#2199: words written while the update was half done are kept and named" || no "#2199: later words lost or not named" "$out"

for HOW in changed link; do
  reset_world; edit_rule; TALOS_UPDATE_DIE_AT=reconcile UPD15 >/dev/null
  if [ "$HOW" = changed ]; then echo x >> "$RULE.bak-update-1.4.5-badf"; else mv "$RULE.bak-update-1.4.5-badf" "$SB/moved-bak"; ln -s "$SB/moved-bak" "$RULE.bak-update-1.4.5-badf"; fi
  out="$(UPD15)"
  { ! grep -q 'OWNER RULE' "$RULE" && [ "$(sha "$RULE")" = "$(sha "$V/current/talos-kit/agent-files/.claude/rules/talos-defaults.md")" ] && <<<"$out" grep -q 'talos-defaults.md: your version could not be put back'; } && ok "#2199: a backup that is $HOW is not put back, and the closing line says so" || no "#2199: backup $HOW" "$out"
done

# a good update, then talos rollback: another run's backups stay backups
reset_world; edit_rule; upd >/dev/null 2>&1; out="$(runtty -- "$(BIN)" rollback --agent "$A" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && ! grep -q 'OWNER RULE' "$RULE" && grep -q 'OWNER RULE' "$RULE.bak-update-$V2"; } && ok "#2199: talos rollback after a good update does not put that update's backup back" || no "#2199: a later rollback used an earlier run's backup (rc=$rc)" "$out"

export HOME="$REALHOME"
echo "  update-undo: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
