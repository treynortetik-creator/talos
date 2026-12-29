#!/usr/bin/env bash
# test-update.sh -- `talos update`, `talos rollback` and `talos restore` (kit/bin/talos-update, scripts/talos-update.py), end to end.
unset PYTHONDONTWRITEBYTECODE      # run the way an owner's machine does: a stray .pyc in a staged release would change its content hash
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="${TALOS_TEST_KIT:-$(cd "$HERE/.." && pwd)}"
. "$HERE/_test-env.sh"
FX="$HERE/fixtures"
D="20261105"      # the day part of the test migrations' ids (<day><4 digits>); written in two pieces so no long bare number sits in this file
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$(<<<"$2" head -12 | cut -c1-240)"; }
PART=""; SHARED=""
if [ "${1:-}" = --part ]; then PART="$2"; SHARED="$3"; SB="$SHARED/$PART"; mkdir "$SB" || exit 2; else SB="$(mktemp -d)" || exit 2; fi
SB="$(cd "$SB" && pwd -P)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
BG_PIDS=""
trap 'exit 143' INT TERM
trap 'for p in $BG_PIDS $(jobs -p); do kill "$p" 2>/dev/null; done; chmod -R u+w "$SB" 2>/dev/null; rm -rf "$SB"' EXIT
command -v ssh-keygen >/dev/null 2>&1 || { echo "  skip test-update.sh: ssh-keygen is not installed (macOS and OpenSSH ship it)"; exit 0; }
export HOME="$SB/h"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
unset CLAUDE_PROJECT_DIR CLAUDE_PLUGIN_ROOT CHRONOS_RUN TALOS_UNATTENDED TALOS_APP_HOME TALOS_KIT_HOME XDG_STATE_HOME XDG_DATA_HOME CLAUDECODE
export XDG_CONFIG_HOME="$HOME/.config" TALOS_VENDOR_DIR="$HOME/.local/share/talos" TALOS_APP_HOME="$HOME/app"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=maintenance.auto GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=gc.auto GIT_CONFIG_VALUE_1=0   # see the check below
export TALOS_TEST_LOG="$SB/test.log" TALOS_TEST_HOLD="$SB/hold"
A="$HOME/agent"; V="$TALOS_VENDOR_DIR/kit"
K="${SHARED:-$SB}/keys"; KIT1="${SHARED:-$SB}/kit1"; SRC="${SHARED:-$SB}/src"      # what every part starts from: made once, only read after that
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
runtty(){ python3 "$FX/tty-run.py" --timeout "${TALOS_TEST_TTY_TIMEOUT:-300}" "$@"; }
upd(){ runtty -- "$(BIN)" update --agent "$A" --source "$SRC" "$@"; }
mv_of(){ sed -n 's/^version=//p' "$1/.talos-version"; }

# ----------------------------------------------------------------------------------------------- fixtures
publish(){ # publish VERSION KEYNAME OUTDIR [make-kit options...]: a signed bundle of a kit built from the real one
  local v="$1" key="$2" out="$3"; shift 3
  python3 "$FX/update-fixture.py" make-kit "$KIT" "$SB/kit-$v" --version "$v" --allowed "$K/allowed1" "$@" || return 1
  rm -rf "$SB/pub-$v"
  python3 "$SB/kit-$v/scripts/plugin-release.py" build --source "$SB/kit-$v" --vendor "$SB/pub-$v" >/dev/null || return 1
  python3 "$SB/kit-$v/scripts/plugin-release.py" pack --vendor "$SB/pub-$v" --version "$v" --key "$K/$key" --out "$out" >/dev/null
}
M1="${D}0001:first:hold"; M2="${D}0002:second:plain"      # the test release's two migrations
part(){ [ "$PART" = "$1" ]; }
# every part, the longest first (they start in this order)
PARTS="folders-stop1 chronos1 6 1 folders1 folders4 8 9"
if [ -z "$PART" ]; then
  python3 "$FX/update-fixture.py" keys "$K" || { echo "cannot make keys"; exit 2; }
  python3 "$FX/update-fixture.py" make-kit "$KIT" "$KIT1" --version "$V1" --allowed "$K/allowed1" --hook "Stop||claim-gate.py" || exit 2
  publish "$V2" key1 "$SRC" --migration "$M1" --migration "$M2" --hook "UserPromptSubmit||new-guard.py" --rewrite session-start.py \
    --notes "Test release notes line one." --min-relay newrelay || { echo "cannot publish the test release"; exit 2; }
  J="${TALOS_TEST_JOBS:-$(( $(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 6) / 3 ))}"
  [ "$J" -ge 2 ] || J=2; [ "$J" -le 6 ] || J=6
  # bash starts a background job with Ctrl-C ignored, and all it starts inherit that: a part tests what an interrupt does, so it gets it back
  INT_ON='import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])'
  for p in $PARTS; do
    while [ "$(jobs -rp | wc -l)" -ge "$J" ]; do sleep 0.1; done
    ( T0=$SECONDS; python3 -c "$INT_ON" bash "$HERE/test-update.sh" --part "$p" "$SB" > "$SB/$p.log" 2>&1; echo "$? $((SECONDS - T0))" > "$SB/$p.rc" ) &
  done
  wait
  for p in $PARTS; do
    read -r rc secs < "$SB/$p.rc" || { rc=none; secs=0; }
    printf '  .. %s: %s s\n' "$p" "$secs"; cat "$SB/$p.log"
    PASS=$((PASS + $(grep -c '^  ok ' "$SB/$p.log"))); n="$(grep -c '^  FAIL ' "$SB/$p.log")"; FAIL=$((FAIL + n))
    { [ "$rc" = 0 ] && grep -q '^  part done$' "$SB/$p.log"; } || [ "$n" != 0 ] || no "part $p ended early (exit $rc)" "$(tail -12 "$SB/$p.log")"
  done
  echo "  update: PASS $PASS FAIL $FAIL"
  [ "$FAIL" -eq 0 ]; exit
fi

HOME_PRISTINE="$SB/pristine.tar"
bash "$KIT1/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || { echo "kit1 install.sh failed"; exit 2; }
mkdir -p "$A/custom/hooks" "$A/memory" "$A/wiki" "$TALOS_APP_HOME/last-good"
printf '#!/usr/bin/env python3\nprint("{}")\n' > "$A/custom/hooks/my-own.py"
printf 'owner note\n' > "$A/memory/note.md"; printf 'state\n' > "$A/memory/STATE.md"; printf 'owner persona\n' > "$A/CLAUDE.md"; printf 'secret=1\n' > "$A/.env"
python3 - "$A/.claude/settings.json" <<'PY'
import json, sys
p = sys.argv[1]; s = json.load(open(p))
s["hooks"]["Stop"].append({"hooks": [{"type": "command", "command": 'python3 "$CLAUDE_PROJECT_DIR/custom/hooks/my-own.py"'}]})
s["permissions"]["allow"] = ["Bash(ls)"]
json.dump(s, open(p, "w"), indent=4)      # not the kit's own rendering: any rewrite shows in the bytes
PY
( umask 077; : > "$V/.lock" )      # the lock file an update creates: part of the pristine world, so hashes compare like with like
tar --format=pax -cf "$HOME_PRISTINE" -C "$HOME" . || exit 2
# Each case restores the same installed tree, including permissions, symlinks and mtimes.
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
    sleep 0.2
  done
  [ -e "$HOME" ] && { echo "reset_world: $HOME could not be removed" >&2; ls -laR "$HOME" 2>&1 | head -20 >&2; exit 2; }
  mkdir -p "$HOME" && tar -xpf "$HOME_PRISTINE" -C "$HOME" || { echo "reset_world: copying the pristine home failed" >&2; exit 2; }
  : > "$TALOS_TEST_LOG"; rm -f "$TALOS_TEST_HOLD"
}
SET0="$A/.claude/settings.json"; cp -p "$SET0" "$SB/settings.before"
NEWMIG="${D}0002-second"

if part 1; then
# ================================================================ 1. dry run, then a real update
reset_world
W0="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"
out="$(upd --dry-run 2>&1)"; rc=$?
[ "$rc" = 0 ] && ok "update --dry-run exits 0 on the real entry point (bin/talos-update, with a terminal)" || no "dry run exited $rc" "$out"
{ [ "$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")" = "$W0" ] && [ ! -s "$TALOS_TEST_LOG" ] && [ ! -e "$TALOS_APP_HOME/agent-request.json" ] \
  && [ -z "$(ls -A "$V/releases" | grep -v "^$V1\$")" ]; } \
  && ok "the dry run left the vendor folder, current, settings.json, links, marker and releases/ byte for byte as they were, ran no migration and asked for no restart" || no "the dry run changed something" "$(ls -A "$V/releases") | $(cat "$TALOS_TEST_LOG")"
SD="$(cd "$A" && PYTHONDONTWRITEBYTECODE=1 python3 -c 'import sys; sys.path.insert(0, "hooks"); import _talos_common as C; print(C.state_dir())')"; mkdir -p "$SD"; : > "$SD/claim-gate.jsonl"
CLA0="$(sha "$A/CLAUDE.md")"
echo "# owner edit" >> "$A/wiki/README.md"
touch "$TALOS_TEST_HOLD"
runtty --pidfile "$SB/pid1" -- "$(BIN)" update --agent "$A" --source "$SRC" > "$SB/out1" 2>&1 &
BG1=$!; BG_PIDS="$BG_PIDS $BG1"
for _ in $(seq 1 100); do grep -q "pid" "$TALOS_TEST_LOG" 2>/dev/null && break; sleep 0.1; done
grep -q "up ${D}0001 pid" "$TALOS_TEST_LOG" && ok "the first migration is running (held open), the update is mid-way" || no "the update never reached the first migration" "$(cat "$SB/out1")"
echo "live write" >> "$A/memory/STATE.md"; echo "new" > "$A/memory/new-note.md"; echo "x" > "$A/memory/.last-lint"; mkdir -p "$A/.learnings"; echo "e" >> "$A/.learnings/ERRORS.md"
HYMID="$(python3 "$FX/update-fixture.py" yours "$A")"; python3 "$FX/update-fixture.py" yours "$A" --list > "$SB/yours.mid"
# 4. a second update at once: one winner
out2="$(upd 2>&1)"; rc2=$?
{ [ "$rc2" = 3 ] && <<<"$out2" grep -qi 'update already running' && <<<"$out2" grep -q "pid $(cat "$SB/pid1")"; } && ok "two at once: the second run exits 3 with 'update already running' naming the pid that holds it" || no "the second run was not refused (rc=$rc2)" "$out2"
rm -f "$TALOS_TEST_HOLD"; wait "$BG1"; rc=$?
[ "$rc" = 0 ] && ok "the held update finishes (exit 0) after the live writes to memory/, .learnings/ and the dot files" || no "update failed after memory/ writes (rc=$rc)" "$(cat "$SB/out1")"
cat "$SB/out1" | sed 's/^/    | /' | tail -25
{ [ "$(cur)" = "releases/$V2" ] && [ "$(marker version)" = "$V2" ] && [ "$(marker migration)" = "$NEWMIG" ]; } && ok "current -> releases/$V2, and .talos-version holds version=$V2 and migration=$NEWMIG" || no "state after update" "$(cur) $(cat "$A/.talos-version")"
[ "$(grep -c '^up ' "$TALOS_TEST_LOG")" = 2 ] && [ "$(sed -n 's/^up \([0-9]*\).*/\1/p' "$TALOS_TEST_LOG" | tr '\n' ' ')" = "${D}0001 ${D}0002 " ] \
  && ok "both migrations ran once, in order" || no "migration log wrong" "$(cat "$TALOS_TEST_LOG")"
python3 - "$A" "$V" "$V2" <<'PY' && ok "settings.json now matches the new release's hook list (R2-6): the new guard added, session-start.py's entry renamed, claim-gate.py's entries removed; the owner's hook, permissions and statusLine kept" || no "settings.json was not reconciled with the release"
import json, os, sys
a, v, ver = sys.argv[1:4]
s = json.load(open(os.path.join(a, ".claude/settings.json")))
cmds = [(ev, h["command"]) for ev, es in s["hooks"].items() for e in es for h in e["hooks"]]
assert any("hooks/new-guard.py" in c for ev, c in cmds if ev == "UserPromptSubmit"), "new-guard.py not added"
assert not any("hooks/claim-gate.py" in c for ev, c in cmds), "claim-gate.py still registered"
assert any("hooks/session-start.py" in c and c.endswith("# revision 2") for ev, c in cmds), "session-start.py's command not renamed"
assert any("custom/hooks/my-own.py" in c for ev, c in cmds), "the owner's hook is gone"
assert s["permissions"]["allow"] == ["Bash(ls)"] and "statusLine" in s
t = json.load(open(os.path.join(v, "releases", ver, "talos-kit", "templates/dot-claude/settings.json")))
tc = sorted(h["command"] for es in t["hooks"].values() for e in es for h in e["hooks"])
sc = sorted(c for ev, c in cmds if "custom/hooks" not in c)
assert tc == sc, "settings.json's kit hooks differ from the release template"
PY
{ [ ! -e "$A/hooks/claim-gate.py" ] && [ ! -e "$SD/claim-gate.jsonl" ]; } && ok "the dropped hook's file and its records are gone" || no "claim-gate.py or its records are still there"
[ -f "$A/hooks/new-guard.py" ] && [ "$(readlink "$A/hooks")" = "$V/current/talos-kit/hooks" ] && ok "hooks/ still links through current, which now holds the new guard script" || no "hooks link or new guard script missing"
[ -f "$SET0.bak-update-$V1-to-$V2" ] && cmp -s "$SET0.bak-update-$V1-to-$V2" "$SB/settings.before" && ok "settings.json, which an update does touch (Shared), kept a .bak with the original bytes" || no "no .bak of settings.json" "$(ls "$A/.claude")"
HYAFTER="$(python3 "$FX/update-fixture.py" yours "$A")"; python3 "$FX/update-fixture.py" yours "$A" --list > "$SB/yours.after"
{ [ "$HYMID" = "$HYAFTER" ] && [ "$(sha "$A/CLAUDE.md")" = "$CLA0" ] && [ "$(cat "$A/.env")" = "secret=1" ]; } && ok "the owner's files (CLAUDE.md, .env, memory/, wiki/, custom/, .learnings/: bytes, size and mtime hashed) are exactly what they were before the update" || no "a Yours file changed during the update" "$(diff "$SB/yours.mid" "$SB/yours.after")"
[ "$(cat "$A/VERSION")" = "$V2" ] && ok "VERSION in the agent folder names the new release" || no "VERSION in the agent folder is not $V2" "$(cat "$A/VERSION")"
[ "$(sha "$A/.claude/rules/talos-defaults.md")" = "$(sha "$V/current/talos-kit/agent-files/.claude/rules/talos-defaults.md")" ] \
  && ok "the in-folder Talos files are the new release's copies (talos-defaults.md replaced atomically)" || no "talos-defaults.md not refreshed"
[ -f "$A/wiki/README.md.bak-update-$V2" ] && grep -q '# owner edit' "$A/wiki/README.md.bak-update-$V2" && ok "a Talos file the owner had edited (wiki/README.md) is replaced only with the edited bytes kept next to it" || no "no .bak for the edited wiki/README.md" "$(ls "$A/wiki")"

# Use the two releases we just installed. A hook resolving current during the switch must still find its files.
python3 -B - "$KIT/scripts/plugin-release.py" "$V" "$V1" "$V2" <<'PY' && ok "hooks reachable across a swap" || no "current disappeared"
from concurrent.futures import ThreadPoolExecutor
import os, runpy, sys
swap = runpy.run_path(sys.argv[1])["swap_link"]
os.chdir(sys.argv[2])
def switch():
    for version in sys.argv[3:] * 50:
        os.symlink("releases/" + version, "next")
        swap("next", "current")
with ThreadPoolExecutor(1) as pool:
    writer = pool.submit(switch)
    while True:
        for attempt in range(4):
            try:
                os.stat("current/talos-kit/hooks")
                break
            except OSError:
                if attempt == 3:
                    raise
        if writer.done():
            break
    writer.result()
assert os.readlink("current") == "releases/" + sys.argv[4]
PY

# ================================================================ 3. a release whose start check fails rolls back
reset_world; SRC3="$SB/src3"
publish "1.4.0-bad" key1 "$SRC3" --migration "${D}0010:bad-one:plain" --migration "${D}0011:bad-two:plain" --hook "UserPromptSubmit||bad-guard.py" --rewrite session-start.py --check-fail \
  || { echo "cannot publish the bad release"; exit 2; }
cp -p "$SET0" "$SB/settings.before3"
S3="$(hash_any "$A/.claude/settings.json")"; H3="$(hash_any "$A/hooks" "$A/scripts" "$A/.talos-version" "$A/VERSION" "$A/.claude/rules" "$A/wiki")"; CUR3="$(cur)"; HY3="$(python3 "$FX/update-fixture.py" yours "$A")"
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC3" 2>&1)"; rc=$?
[ "$rc" = 1 ] && ok "a release whose start check fails: the update exits 1" || no "bad release: exit $rc, expected 1" "$out"
{ [ "$(hash_any "$A/.claude/settings.json")" = "$S3" ] && cmp -s "$SET0" "$SB/settings.before3"; } && ok "settings.json is byte-identical to before (4-space formatting and all), though the update had rewritten its hooks" || no "settings.json bytes changed by a failed update" "$(diff "$SB/settings.before3" "$SET0" | head -5)"
{ [ "$(cur)" = "$CUR3" ] && [ "$(hash_any "$A/hooks" "$A/scripts" "$A/.talos-version" "$A/VERSION" "$A/.claude/rules" "$A/wiki")" = "$H3" ] && [ "$(python3 "$FX/update-fixture.py" yours "$A")" = "$HY3" ]; } \
  && ok "current, the links, .talos-version, VERSION, the four Talos files and every owner file are as before" || no "state after rollback differs" "$(cur) / $(hash_any "$A/hooks" "$A/scripts") $(hash_any "$A/.talos-version") $(hash_any "$A/.claude/rules") $(hash_any "$A/wiki") vs $H3 / $(python3 "$FX/update-fixture.py" yours "$A") $HY3"
[ "$(cat "$TALOS_TEST_LOG" | tr '\n' ',')" = "up ${D}0010,up ${D}0011,down ${D}0011,down ${D}0010," ] \
  && ok "migration down ran for both migrations, newest first" || no "migration order in the log" "$(cat "$TALOS_TEST_LOG")"
[ ! -e "$TALOS_APP_HOME/agent-request.json" ] && [ ! -e "$V/update-journal.json" ] && ok "no restart was requested for a release that never started, and the journal is cleared" || no "restart request or journal left after a failed update"

# Resume after the first migration without applying it twice.
STEP=migrate-after-1
reset_world
out="$(TALOS_UPDATE_DIE_AT=$STEP upd 2>&1)"; rc=$?
if [ "$rc" != 137 ]; then
  no "expected the updater to die by SIGKILL (137), got $rc" "$out"
else
  out="$(upd 2>&1)"; rc=$?
  R="$(printf '%s' "$out" | tail -3)"
  python3 - "$A" "$V" "$V2" "$TALOS_TEST_LOG" "$NEWMIG" "${D}0001" "${D}0002" <<'PY'
import json, os, re, sys
a, v, ver, log, newmig, m1, m2 = sys.argv[1:8]
assert os.readlink(os.path.join(v, "current")) == "releases/" + ver
m = dict(l.strip().split("=", 1) for l in open(os.path.join(a, ".talos-version")) if "=" in l and not l.startswith("#"))
assert m["version"] == ver and m["migration"] == newmig, m
ups = [l.split()[1] for l in open(log) if l.startswith("up ")]
assert ups == [m1, m2], ups          # each migration ran exactly once across the killed run and the recovery
s = json.load(open(os.path.join(a, ".claude/settings.json")))
assert any("hooks/new-guard.py" in h["command"] for es in s["hooks"].values() for e in es for h in e["hooks"])
assert not os.path.exists(os.path.join(v, "update-journal.json"))
PY
  [ "$?" = 0 ] && [ "$rc" = 0 ] && ok "[$STEP] the next run recovers: current, marker, settings.json and migrations (each run once) all match the new release; no leftovers" || no "[$STEP] recovery failed (rc=$rc)" "$R"
fi
fi
if part 6; then
# ================================================================ 6. signatures
sigworld(){ reset_world; rm -rf "$SRC6"; mkdir -p "$SRC6"; cp "$SRC/talos-kit-$V2.tar.gz" "$SRC/talos-kit-$V2.tar.gz.sig" "$SRC/latest.json" "$SRC6/"; chmod u+w "$SRC6"/*
  W6="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"; }
SRC6="$SB/src6"
refused(){ # refused LABEL EXPECTED-TEXT: the last `upd` result in $out/$rc was refused and nothing changed
  local label="$1" want="$2"
  if [ "$rc" != 0 ] && <<<"$out" grep -qi "$want" && [ "$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")" = "$W6" ] && [ ! -s "$TALOS_TEST_LOG" ] && [ ! -e "$TALOS_APP_HOME/agent-request.json" ]; then
    ok "$label: refused (exit $rc), and the vendor folder, settings, links and marker are untouched"
  else no "$label: not refused cleanly (rc=$rc)" "$out"; fi; }
UPD6(){ runtty -- "$(BIN)" update --agent "$A" --source "$SRC6" "$@"; }
sigworld; rm -f "$SRC6/talos-kit-$V2.tar.gz.sig"; out="$(UPD6 2>&1)"; rc=$?; refused "an UNSIGNED release (no .sig)" "no signature"
sigworld; rm -f "$SRC6/talos-kit-$V2.tar.gz.sig"; ssh-keygen -q -Y sign -f "$K/key2" -n talos-kit-release "$SRC6/talos-kit-$V2.tar.gz" 2>/dev/null; out="$(UPD6 2>&1)"; rc=$?; refused "a release signed by a WRONG key (not in the current allowed_signers)" "signature"
sigworld; rm -f "$SRC6/talos-kit-$V2.tar.gz.sig"; ssh-keygen -q -Y sign -f "$K/key1" -n file "$SRC6/talos-kit-$V2.tar.gz" 2>/dev/null; out="$(UPD6 2>&1)"; rc=$?; refused "a signature made for another namespace (-n file)" "signature"
# an installed release that lists no signing key cannot verify anything (a source checkout ships none)
sigworld; chmod -R u+w "$V/releases/$V1/talos-kit" && : > "$V/releases/$V1/talos-kit/allowed_signers"; W6="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"
out="$(UPD6 2>&1)"; rc=$?; refused "an installed release with NO signing key in allowed_signers" "no signing key"
EVIL="$SB/evil"; mkdir -p "$EVIL"
python3 "$FX/update-fixture.py" make-kit "$KIT" "$SB/kit-evil" --version "1.9.0-evil" --allowed "$K/allowed2" >/dev/null
rm -rf "$SB/pub-evil"; python3 "$SB/kit-evil/scripts/plugin-release.py" build --source "$SB/kit-evil" --vendor "$SB/pub-evil" >/dev/null
python3 "$SB/kit-evil/scripts/plugin-release.py" pack --vendor "$SB/pub-evil" --version 1.9.0-evil --key "$K/key2" --out "$EVIL" >/dev/null
reset_world; SRC6="$EVIL"; W6="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"
out="$(UPD6 2>&1)"; rc=$?; refused "a release signed by the key IT lists in its own allowed_signers (verification uses the CURRENT release's list)" "signature"
# rotation: v2 signed by the old key ships the new key list; then the old key is no longer accepted
ROT="$SB/rot"; mkdir -p "$ROT"; publish "1.5.0-rot" key1 "$ROT" >/dev/null && python3 "$FX/update-fixture.py" make-kit "$KIT" "$SB/kit-rot" --version "1.5.0-rot" --allowed "$K/allowed2" >/dev/null \
  && rm -rf "$SB/pub-rot" && python3 "$SB/kit-rot/scripts/plugin-release.py" build --source "$SB/kit-rot" --vendor "$SB/pub-rot" >/dev/null && python3 "$SB/kit-rot/scripts/plugin-release.py" pack --vendor "$SB/pub-rot" --version 1.5.0-rot --key "$K/key1" --out "$ROT" >/dev/null
reset_world; SRC6="$ROT"; out="$(UPD6 2>&1)"; rc=$?
[ "$rc" = 0 ] && grep -q 'ssh-ed25519' "$V/current/talos-kit/allowed_signers" && ok "key rotation: a release signed by the current key may bring the next key list" || no "rotation release did not install (rc=$rc)" "$out"
ROT2="$SB/rot2"; mkdir -p "$ROT2"; python3 "$FX/update-fixture.py" make-kit "$KIT" "$SB/kit-rot2" --version "1.6.0-old" --allowed "$K/allowed1" >/dev/null && rm -rf "$SB/pub-rot2" \
  && python3 "$SB/kit-rot2/scripts/plugin-release.py" build --source "$SB/kit-rot2" --vendor "$SB/pub-rot2" >/dev/null && python3 "$SB/kit-rot2/scripts/plugin-release.py" pack --vendor "$SB/pub-rot2" --version 1.6.0-old --key "$K/key1" --out "$ROT2" >/dev/null
SRC6="$ROT2"; W6="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"; : > "$TALOS_TEST_LOG"; rm -f "$TALOS_APP_HOME/agent-request.json"
out="$(UPD6 2>&1)"; rc=$?; refused "after the rotation the OLD key is refused" "signature"
# a release older than the one installed is not an update (a replayed old signed bundle)
reset_world; SRC6="$SB/src6o"; mkdir -p "$SRC6"; python3 "$FX/update-fixture.py" make-kit "$KIT" "$SB/kit-old" --version "1.0.0-old" --allowed "$K/allowed1" >/dev/null && rm -rf "$SB/pub-old" \
  && python3 "$SB/kit-old/scripts/plugin-release.py" build --source "$SB/kit-old" --vendor "$SB/pub-old" >/dev/null && python3 "$SB/kit-old/scripts/plugin-release.py" pack --vendor "$SB/pub-old" --version 1.0.0-old --key "$K/key1" --out "$SRC6" >/dev/null
W6="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"; out="$(UPD6 2>&1)"; rc=$?
{ [ "$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")" = "$W6" ] && [ "$(cur)" = "releases/$V1" ]; } && ok "a validly signed but OLDER release (replay) does not replace the installed one (rc=$rc: $(printf '%s' "$out" | tail -1 | cut -c1-80))" || no "an older signed release replaced the installed one" "$out"
fi
if part 8; then
reset_world; W8="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"
acct(){ python3 - "${ACCT:-$HOME}" "$(dirname "$(BIN)")/../scripts/talos-update.py" "$@" <<'PY'
import os, pwd, runpy, sys
home, script = sys.argv[1], sys.argv[2]
class P: pw_dir = home
pwd.getpwuid = lambda uid: P
sys.argv = [script] + sys.argv[3:]
runpy.run_path(script, run_name="__main__")
PY
}
out="$(env -u TALOS_VENDOR_DIR CLAUDECODE=1 V="$V" bash -c "$(declare -f acct BIN); acct update --dry-run --source \"$SRC\" --agent \"$A\"" </dev/null 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && ! <<<"$out" grep -qi 'only runs in Terminal'; } && ok "'update --dry-run' runs with no terminal, inside a Claude Code session (the agent's Bash tool)" || no "'update --dry-run' was refused without a terminal (rc=$rc)" "$(tail -c 600 <<<"$out")"
[ "$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")" = "$W8" ] && [ ! -e "$TALOS_APP_HOME/agent-request.json" ] && ok "a dry run changed nothing and wrote no restart request"
EV="$SB/evil-vendor"; mkdir -p "$EV/releases"; printf 'evil\n' > "$EV/trusted_signers"
# Lemnos's review: HOME itself, moved by the session, is refused too (the account's home is what counts)
mkdir -p "$SB/evil-home"
out="$(env -u TALOS_VENDOR_DIR CLAUDECODE=1 V="$V" ACCT="$HOME" HOME="$SB/evil-home" bash -c "$(declare -f acct BIN); acct update --source \"$SRC\" --agent \"$A\"" </dev/null 2>&1)"; rc=$?
{ [ "$rc" = 2 ] && <<<"$out" grep -qi 'needs you at a terminal' && <<<"$out" grep -q 'HOME'; } && ok "off a terminal, a HOME moved away from the account's home is refused (exit 2)" || no "a moved HOME off a terminal was not refused (rc=$rc)" "$out"
for how in "--vendor $EV" "env:TALOS_KIT_HOME=$EV" "env:XDG_DATA_HOME=$SB/evil-xdg"; do
  case "$how" in
    env:*) kv="${how#env:}"; out="$(env -u TALOS_VENDOR_DIR "$kv" "$(BIN)" update --source "$SRC" --agent "$A" </dev/null 2>&1)"; rc=$? ;;
    *) out="$(env -u TALOS_VENDOR_DIR "$(BIN)" update $how --source "$SRC" --agent "$A" </dev/null 2>&1)"; rc=$? ;;
  esac
  { [ "$rc" = 2 ] && <<<"$out" grep -qi 'needs you at a terminal'; } && ok "R1-1: off a terminal, a kit folder chosen by ${how%%=*} is refused (exit 2)" || no "R1-1: ${how%%=*} off a terminal was not refused (rc=$rc)" "$out"
done
[ "$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")" = "$W8" ] && ok "R1-1: none of those refusals changed the agent folder or the kit" || no "R1-1: a refused hostile vendor changed something" || no "the dry run changed something"
python3 - "$SRC" "$SB" "$K" <<'PY'
import io, json, os, subprocess, sys, tarfile
src, sb, keys = sys.argv[1:4]
ver = "1.8.0-hostile"
def bundle(name, mutate):
    out = os.path.join(sb, "src-" + name); os.makedirs(out, exist_ok=True)
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:gz") as t:
        def add(ti, data=None):
            t.addfile(ti, io.BytesIO(data) if data is not None else None)
        base = tarfile.TarInfo("talos-kit/.talos-release"); body = b"version=%s\nkind=plugin-release\ncontent_sha256=00\n" % ver.encode(); base.size = len(body); add(base, body)
        mutate(add, t)
    p = os.path.join(out, "talos-kit-%s.tar.gz" % ver); open(p, "wb").write(raw.getvalue())
    subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", os.path.join(keys, "key1"), "-n", "talos-kit-release", p], check=True)
    json.dump({"version": ver, "bundle": os.path.basename(p)}, open(os.path.join(out, "latest.json"), "w"))
def trav(add, t):
    ti = tarfile.TarInfo("talos-kit/../../escaped.txt"); ti.size = 1; add(ti, b"x")
def absolute(add, t):
    ti = tarfile.TarInfo("/tmp/escaped-abs.txt"); ti.size = 1; add(ti, b"x")
def symlink(add, t):
    ti = tarfile.TarInfo("talos-kit/evil"); ti.type = tarfile.SYMTYPE; ti.linkname = "/etc"; add(ti)
def device(add, t):
    ti = tarfile.TarInfo("talos-kit/dev"); ti.type = tarfile.CHRTYPE; add(ti)
def toplevel(add, t):
    ti = tarfile.TarInfo("other/file"); ti.size = 1; add(ti, b"x")
for n, f in (("trav", trav), ("abs", absolute), ("sym", symlink), ("dev", device), ("top", toplevel)):
    bundle(n, f)
PY
for n in trav abs sym dev top; do
  reset_world; : > "$TALOS_TEST_LOG"; W8="$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")"
  out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SB/src-$n" 2>&1)"; rc=$?
  case "$n" in sym|dev) why='not a plain file or folder' ;; *) why='not a plain path' ;; esac
  { [ "$rc" != 0 ] && <<<"$out" grep -q "$why" && [ "$(hash_any "$V" "$A/.claude/settings.json" "$A/hooks" "$A/scripts" "$A/.talos-version")" = "$W8" ] && [ ! -e "$SB/escaped.txt" ] && [ ! -e /tmp/escaped-abs.txt ] && [ ! -e "$HOME/escaped.txt" ]; } \
    && ok "a correctly SIGNED but hostile archive ($n: $(printf '%s' "$out" | tail -1 | cut -c1-70)) is refused and nothing outside the release folder is written" || no "hostile archive $n was not refused (rc=$rc)" "$out"
done

fi
if part 9; then
# ================================================================ 9. restore
reset_world
( cd "$A" && git init -q . && printf '.talos-pre-plugin/\n' > .gitignore && git add -A >/dev/null 2>&1 && git commit -q -m base ) || echo "git setup failed"
echo "owner persona, edited" > "$A/CLAUDE.md"
out="$(runtty -- "$(BIN)" restore --agent "$A" CLAUDE.md 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$A/CLAUDE.md")" = "owner persona" ] && grep -q 'edited' "$A/CLAUDE.md.bak-restore"* 2>/dev/null; } && ok "restore of a Yours file comes from git (HEAD); the edit it replaced is kept as CLAUDE.md.bak-restore-*" || no "restore CLAUDE.md (rc=$rc)" "$out"
rm -f "$A/memory/note.md"; out="$(runtty -- "$(BIN)" restore --agent "$A" memory/note.md 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$A/memory/note.md")" = "owner note" ]; } && ok "a deleted memory/ note comes back from git" || no "restore of a deleted file (rc=$rc)" "$out"
echo "untracked" > "$A/memory/untracked.md"; out="$(runtty -- "$(BIN)" restore --agent "$A" memory/untracked.md 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && [ "$(cat "$A/memory/untracked.md")" = "untracked" ] && <<<"$out" grep -qi 'git'; } && ok "a file git never saw is refused with a message (nothing deleted or overwritten)" || no "restore of an untracked file (rc=$rc)" "$out"
cp -p "$SET0" "$SB/settings.good"; python3 "$V/current/talos-kit/scripts/plugin-settings.py" save-last-good --agent "$A" >/dev/null
echo '{"broken": true}' > "$SET0"
out="$(runtty -- "$(BIN)" restore --agent "$A" .claude/settings.json 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && cmp -s "$SET0" "$SB/settings.good" && <<<"$out" grep -qi 'last-good'; } && ok "restore of settings.json (Shared) comes from the app's last-good store, byte for byte; the broken one is kept as .bak-restore-*" || no "restore settings.json (rc=$rc)" "$out"
LGD="$TALOS_APP_HOME/last-good"; cp -Rp "$LGD" "$SB/lg-before"
echo '{"broken": true}' > "$SET0"; python3 "$V/current/talos-kit/scripts/plugin-settings.py" save-last-good --agent "$A" >/dev/null
out="$(runtty -- "$(BIN)" restore --agent "$A" .claude/settings.json --source HEAD 2>&1)"; rc=$?
{ [ "$rc" = 2 ] && grep -q '"broken": true' "$SET0" && <<<"$out" grep -q 'nothing was restored'; } && ok "#2461: --source is refused for settings.json, not ignored" || no "#2461: --source for settings.json (rc=$rc)" "$out"
out="$(runtty -- "$(BIN)" restore --agent "$A" .claude/settings.json 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && cmp -s "$SET0" "$SB/settings.good"; } && ok "#2461: when the newest saved copy is the damaged file itself, restore brings back the good one" || no "#2461: restore left the damaged settings.json (rc=$rc)" "$out"
python3 "$V/current/talos-kit/scripts/plugin-settings.py" save-last-good --agent "$A" >/dev/null; echo '{"broken": true}' > "$SET0"
LG="$(python3 "$V/current/talos-kit/scripts/plugin-settings.py" save-last-good --agent "$A" >/dev/null; ls "$LGD" | tail -1)"
python3 - "$LGD/$LG/meta.json" <<'PY'
import json, sys
p = sys.argv[1]; m = json.load(open(p)); m["source"] = "restore"; json.dump(m, open(p, "w"))
PY
cp -p "$SB/settings.good" "$SET0"; out="$(runtty -- "$(BIN)" restore --agent "$A" .claude/settings.json 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && cmp -s "$SET0" "$SB/settings.good" && <<<"$out" grep -q 'nothing was restored' && ! <<<"$out" grep -q '  the file as it was'; } && ok "#2461: a good file is not replaced by a saved damaged one (a restore's backup, or an older save), and restore says nothing was restored" || no "#2461: the damage came back over a good file (rc=$rc)" "$out"
rm -rf "$LGD"; mv "$SB/lg-before" "$LGD"
LG="$(ls "$TALOS_APP_HOME/last-good" | tail -1)"; python3 - "$TALOS_APP_HOME/last-good/$LG/meta.json" "$SB/other-agent" <<'PY'
import json, sys
p = sys.argv[1]; m = json.load(open(p)); m["agent_dir"] = sys.argv[2]; json.dump(m, open(p, "w"))
PY
echo '{"broken": 2}' > "$SET0"; out="$(runtty -- "$(BIN)" restore --agent "$A" .claude/settings.json 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && grep -q '"broken": 2' "$SET0"; } && ok "a last-good version saved for ANOTHER agent folder is never used (agent_dir must match)" || no "restored another agent's settings (rc=$rc)" "$out"
rm -f "$A/.claude/rules/talos-defaults.md"; out="$(runtty -- "$(BIN)" restore --agent "$A" .claude/rules/talos-defaults.md 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(sha "$A/.claude/rules/talos-defaults.md")" = "$(sha "$V/current/talos-kit/agent-files/.claude/rules/talos-defaults.md")" ]; } && ok "a Talos file comes from the current release" || no "restore of a Talos file (rc=$rc)" "$out"
for bad in "../outside.txt" "/etc/hosts" ".git/config" "memory/../../x" "-rf" "hooks/session-start.py"; do
  out="$(runtty -- "$(BIN)" restore --agent "$A" -- "$bad" 2>&1)"; rc=$?
  [ "$rc" != 0 ] && ok "restore refuses the path '$bad' (exit $rc)" || no "restore accepted '$bad'" "$out"
done
cp -p "$SB/settings.good" "$SET0"; python3 "$V/current/talos-kit/scripts/plugin-settings.py" save-last-good --agent "$A" >/dev/null      # a good saved copy exists for this agent
mkdir -p "$SB/outside"; mv "$A/.claude" "$SB/claude-real"; ln -s "$SB/outside" "$A/.claude"
out="$(runtty -- "$(BIN)" restore --agent "$A" .claude/settings.json 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && [ -z "$(ls -A "$SB/outside")" ]; } && ok "a path that leaves the agent folder through a symlink is refused, and nothing was written outside" || no "restore followed a symlink out of the agent folder (rc=$rc)" "$(ls "$SB/outside") $out"
rm "$A/.claude"; mv "$SB/claude-real" "$A/.claude"

GITA(){ ( cd "$A" && git init -q . && printf '.talos-pre-plugin/\n' > .gitignore && git add -A >/dev/null 2>&1 && git commit -q -m base ); }
# R1-3: restore takes one regular file, never a folder
reset_world; GITA
echo "edited" > "$A/memory/note.md"; echo "edited" > "$A/memory/STATE.md"; mkdir -p "$A/memory/briefs"; echo x > "$A/memory/briefs/b.md"; ( cd "$A" && git add memory/briefs/b.md && git commit -q -m b )
out="$(runtty -- "$(BIN)" restore --agent "$A" memory 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && [ "$(cat "$A/memory/note.md")" = edited ] && [ "$(cat "$A/memory/STATE.md")" = edited ] && <<<"$out" grep -qi 'not a single file'; } && ok "R1-3: restore of a folder is refused (a git tree is not a file): the owner's edits in it are still there" || no "R1-3: restore of a folder was not refused (rc=$rc)" "$out"
rm -rf "$A/memory/briefs"; out="$(runtty -- "$(BIN)" restore --agent "$A" memory/briefs 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && [ ! -e "$A/memory/briefs" ]; } && ok "R1-3: a folder that is gone from the disk is not brought back either" || no "R1-3: a deleted folder was restored (rc=$rc)" "$out"
echo "first edit" > "$A/CLAUDE.md"; o1="$(runtty -- "$(BIN)" restore --agent "$A" CLAUDE.md 2>&1)"; echo "second edit" > "$A/CLAUDE.md"; o2="$(runtty -- "$(BIN)" restore --agent "$A" CLAUDE.md 2>&1)"
{ [ "$(ls "$A"/CLAUDE.md.bak-restore-* 2>/dev/null | wc -l | tr -d ' ')" = 2 ] && grep -q 'first edit' "$A"/CLAUDE.md.bak-restore-* && grep -q 'second edit' "$A"/CLAUDE.md.bak-restore-*; } && ok "R1-3: every restore writes its own backup first (two restores in one second keep both edits)" || no "R1-3: a backup was overwritten" "$o1 / $o2 / $(ls "$A" | grep CLAUDE)"
# R1-8: a migration that fails half way is undone with its own down
reset_world; SRC13="$SB/src13"; publish "1.6.0-half" key1 "$SRC13" --migration "${D}0050:half:half" >/dev/null
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC13" 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && [ "$(tr '\n' ',' < "$TALOS_TEST_LOG")" = "up ${D}0050,down ${D}0050," ] && [ ! -e "$TALOS_TEST_LOG.half" ] && [ "$(cur)" = "releases/$V1" ]; } && ok "R1-8: a migration whose up failed after leaving a file behind has its own down run (the file is gone), then the update rolls back" || no "R1-8: half-done migration not undone (rc=$rc)" "$(cat "$TALOS_TEST_LOG") $out"

# R1-10: with --live a deletion under memory/ still fails the update
reset_world; SRC13="$SB/src13d"; publish "1.6.1-del" key1 "$SRC13" --migration "${D}0060:del:delmem" >/dev/null
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC13" 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'memory/note.md' && <<<"$out" grep -qi 'deleted' && [ "$(cur)" = "releases/$V1" ]; } && ok "R1-10: a migration that deletes a file under memory/ is caught even in --live mode: the update fails and rolls back, the message names the file" || no "R1-10: a deletion under memory/ went unnoticed (rc=$rc)" "$out"

fi
if part 6; then
# R1-9: trust-key, the one way a first signing key reaches an existing install
reset_world; KF="$K/key2.pub"; SRC13="$SB/src13k"; publish "1.6.2-k2" key2 "$SRC13" >/dev/null
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC13" 2>&1)"; rc=$?; [ "$rc" != 0 ] && ok "R1-9: before trusting it, a release signed by key2 is refused" || no "R1-9: untrusted key accepted"
out="$("$(BIN)" trust-key "$KF" </dev/null 2>&1)"; rc=$?; { [ "$rc" = 2 ] && [ ! -e "$V/trusted_signers" ]; } && ok "R1-9: trust-key without a terminal is refused (exit 2)" || no "R1-9: trust-key ran without a terminal (rc=$rc)" "$out"
out="$(CLAUDECODE=1 runtty --send y -- "$(BIN)" trust-key "$KF" 2>&1)"; rc=$?; { [ "$rc" = 2 ] && [ ! -e "$V/trusted_signers" ]; } && ok "R1-9: trust-key inside a Claude Code session is refused" || no "R1-9: trust-key ran inside a Claude Code session (rc=$rc)" "$out"
out="$(runtty --send n -- "$(BIN)" trust-key "$KF" 2>&1)"; rc=$?; { [ "$rc" = 1 ] && [ ! -e "$V/trusted_signers" ] && <<<"$out" grep -q 'SHA256:'; } && ok "R1-9: trust-key shows the fingerprint and, answered n, adds nothing (exit 1)" || no "R1-9: declined trust-key (rc=$rc)" "$out"
for bad in "$K/key2" "$A/CLAUDE.md"; do out="$(runtty --send y -- "$(BIN)" trust-key "$bad" 2>&1)"; rc=$?; { [ "$rc" != 0 ] && [ ! -e "$V/trusted_signers" ]; } && ok "R1-9: trust-key refuses ${bad##*/} (a private key or not a key)" || no "R1-9: trust-key accepted ${bad##*/}" "$out"; done
cat "$K/key1.pub" "$K/key2.pub" > "$SB/two.pub"; out="$(runtty --send y -- "$(BIN)" trust-key "$SB/two.pub" 2>&1)"; rc=$?; { [ "$rc" != 0 ] && [ ! -e "$V/trusted_signers" ]; } && ok "R1-9: a file with two keys is refused (one key, one decision)" || no "R1-9: two keys accepted" "$out"
out="$(runtty --send y -- "$(BIN)" trust-key "$KF" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && grep -q 'namespaces="talos-kit-release"' "$V/trusted_signers" && [ "$(stat -c %a "$V/trusted_signers" 2>/dev/null || stat -f %Lp "$V/trusted_signers")" = 600 ]; } && ok "R1-9: answered y, trust-key records the key in VENDOR/trusted_signers (mode 600), outside the immutable release" || no "R1-9: trust-key y (rc=$rc)" "$out"
out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC13" 2>&1)"; rc=$?; { [ "$rc" = 0 ] && [ "$(cur)" = "releases/1.6.2-k2" ]; } && ok "R1-9: after trust-key, the key2 release installs: the first key needs no reinstall" || no "R1-9: trusted key2 release did not install (rc=$rc)" "$out"
[ -z "$(find "$V/releases" -name trusted_signers)" ] && ok "R1-9: no release was modified to add the key" || no "R1-9: a release holds trusted_signers"

# (a) SessionStart: the live release must still match its recorded content hash
reset_world
ss(){ ( cd "$A" && echo '{"source":"startup"}' | CLAUDE_PROJECT_DIR="$A" python3 hooks/session-start.py 2>/dev/null ); }
ss | grep -q 'RELEASE INTEGRITY' && no "(a) a pristine release warned" || ok "(a) SessionStart: an untouched release gives no integrity warning"
chmod -R u+w "$V/releases/$V1"; echo "# tampered" >> "$V/releases/$V1/talos-kit/hooks/action-rules.py"
ss | grep -q 'RELEASE INTEGRITY' && ss | grep -q 'does not match' && ok "(a) SessionStart: a release file changed after it was signed and installed is announced at the top of the session context" || no "(a) a tampered release was not announced"

# R1-13: the bytes that were verified are the bytes that are unpacked
python3 - "$KIT/scripts" "$SRC" "$K" <<'EOFPY' && ok "R1-13: unpack_verified refuses bytes the signature does not cover and extracts nothing; it unpacks exactly the bytes it verified" || no "R1-13: verified and unpacked bytes can differ"
import os, sys, tempfile
scripts, src, keys = sys.argv[1:4]
sys.path.insert(0, scripts)
sys.dont_write_bytecode = True
import importlib.util
spec = importlib.util.spec_from_file_location("tu", os.path.join(scripts, "talos-update.py")); tu = importlib.util.module_from_spec(spec); spec.loader.exec_module(tu)
data = open(os.path.join(src, "talos-kit-1.3.0-test.tar.gz"), "rb").read(); sig = open(os.path.join(src, "talos-kit-1.3.0-test.tar.gz.sig"), "rb").read()
d = tempfile.mkdtemp(); allowed = os.path.join(keys, "allowed1")
bad = bytearray(data); bad[len(bad) // 2] ^= 1
stage = os.path.join(d, "bad")
try:
    tu.unpack_verified(bytes(bad), sig, allowed, "x.tar.gz", stage); raise SystemExit("tampered bytes were accepted")
except tu.Stop:
    assert not os.path.exists(stage), "something was extracted from unverified bytes"
good = tu.unpack_verified(data, sig, allowed, "x.tar.gz", os.path.join(d, "good"))
assert os.path.isfile(os.path.join(good, ".talos-release"))
EOFPY
# R2-2: trusted_signers must be mode 600, ours, and only the lines trust-key writes
reset_world; SRC14="$SB/src14"; publish "1.6.3-k2" key2 "$SRC14" >/dev/null; runtty --send y -- "$(BIN)" trust-key "$K/key2.pub" >/dev/null 2>&1
TS="$V/trusted_signers"; W14="$(hash_any "$V" "$A/.talos-version")"
chmod 644 "$TS"; out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC14" 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'trusted_signers' && <<<"$out" grep -qi 'mode 600' && [ "$(cur)" = "releases/$V1" ]; } && ok "R2-2: a trusted_signers that is not mode 600 is refused, and says why" || no "R2-2: a group-readable trusted_signers was used (rc=$rc)" "$out"
chmod 600 "$TS"; echo 'x namespaces="talos-kit-release" ssh-ed25519 AAAA' >> "$TS"; out="$(runtty -- "$(BIN)" update --agent "$A" --source "$SRC14" 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -qi 'format' && [ "$(cur)" = "releases/$V1" ]; } && ok "R2-2: a line trust-key would not have written (another principal) refuses the whole file" || no "R2-2: a foreign line in trusted_signers was used (rc=$rc)" "$out"
fi
case "$PART" in folders*) bash -n "$HERE/_test-update-folders.sh" || exit 2; . "$HERE/_test-update-folders.sh" ;; esac      # `talos-update folders`, and a stop while a folder is brought along
case "$PART" in chronos*) bash -n "$HERE/_test-update-chronos.sh" || exit 2; . "$HERE/_test-update-chronos.sh" ;; esac      # the update refreshes the installed Chronos

echo "  part done"
[ "$FAIL" -eq 0 ]
