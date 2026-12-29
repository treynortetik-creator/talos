#!/usr/bin/env bash
# test-default-agent.sh -- a new agent works right away, with no setup interview.
export PYTHONDONTWRITEBYTECODE=1
set -u
KIT="$(cd "$(dirname "$0")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
T="$(mktemp -d)" || exit 2
case "$T" in /*/*) ;; *) echo "suspicious temp dir: $T" >&2; exit 2;; esac
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok()  { echo "  PASS  $1"; pass=$((pass+1)); }
bad() { echo "  FAIL  $1"; fail=$((fail+1)); }

( cd "$KIT" && tar --exclude=./.git -cf "$T/kit.tar" . ) || exit 2
copy_kit() { mkdir -p "$1" && tar -xf "$T/kit.tar" -C "$1"; }

# ---- 1. fresh render, no interview ----
G="$T/vi"; copy_kit "$G"; mkdir -p "$G/.claude"; cp "$G/templates/dot-claude/settings.json" "$G/.claude/settings.json"
python3 "$G/scripts/render-default.py" --into "$G" >/dev/null 2>&1
( cd "$G" && git init -q && git add -A && git -c user.name=t -c user.email=t@example.com commit -qm day-zero ) >/dev/null 2>&1
( cd "$G" && bash scripts/verify-install.sh >"$T/vi.out" 2>&1 ); vi_rc=$?
if [ "$vi_rc" -eq 0 ] && ! grep -q 'FAIL' "$T/vi.out"; then ok "the default render passes verify-install.sh with 0 failures"
else bad "verify-install.sh on the default render (rc=$vi_rc): $(sed 's/\x1b\[[0-9;]*m//g' "$T/vi.out" | grep FAIL | head -5)"; fi

# ---- 1d. render-default.py never overwrites a tuned CLAUDE.md, or any other file ----
U="$T/tuned"; copy_kit "$U"; printf '# CLAUDE.md\nmy tuned config, hand edited\n' > "$U/CLAUDE.md"; cp "$U/CLAUDE.md" "$T/tuned.orig"
mkdir -p "$U/memory" "$U/wiki"; echo "mine" > "$U/memory/STATE.md"; echo "my me" > "$U/wiki/me.md"
python3 "$U/scripts/render-default.py" --into "$U" >"$T/tuned.out" 2>&1; rrc=$?
{ [ "$rrc" -ne 0 ] && cmp -s "$U/CLAUDE.md" "$T/tuned.orig"; } && ok "a tuned CLAUDE.md survives byte-identical and the renderer exits non-zero" || bad "tuned CLAUDE.md overwritten or exit 0 (rc=$rrc)"
{ [ "$(cat "$U/memory/STATE.md")" = mine ] && [ "$(cat "$U/wiki/me.md")" = "my me" ]; } && ok "other existing files are untouched" || bad "an existing file was overwritten"
S="$T/newkit"; copy_kit "$S"
D="$T/agent"; mkdir -p "$D/.claude/rules" "$D/wiki"
echo "OLD talos defaults" > "$D/.claude/rules/talos-defaults.md"
echo "my own rule" > "$D/.claude/rules/mine.md"
echo "my own config" > "$D/CLAUDE.md"
echo "my own me" > "$D/wiki/me.md"
bash "$S/scripts/upgrade.sh" --into "$D" --no-gate >"$T/up.out" 2>&1; up_rc=$?
[ "$up_rc" -eq 0 ] && ok "upgrade.sh exits 0" || bad "upgrade.sh exited $up_rc: $(tail -3 "$T/up.out")"
[ "$(cat "$D/wiki/me.md")" = "my own me" ] && ok "upgrade left wiki/me.md unchanged" || bad "wiki/me.md was touched by the upgrade"
cmp -s "$D/.claude/rules/talos-defaults.md" "$S/.claude/rules/talos-defaults.md" && ok "upgrade updated talos-defaults.md" || bad "talos-defaults.md was not updated"
[ "$(cat "$D/.claude/rules/mine.md")" = "my own rule" ] && ok "upgrade left the owner's rules file alone" || bad "owner rules file was touched"
[ "$(cat "$D/CLAUDE.md")" = "my own config" ] && ok "upgrade left CLAUDE.md alone" || bad "CLAUDE.md was touched"
# an update puts the memory rules in only where CLAUDE.md does not already hold them
python3 - "$S/scripts" "$T/sync" <<'PY' && ok "update places talos-memory.md only without [R-07]" || bad "update placed talos-memory.md wrongly"
import os, sys
sys.path.insert(0, sys.argv[1])
import _update_files as U
new = os.path.join(sys.argv[2], "new")
os.makedirs(os.path.join(new, U.MEMORY_DIR, ".claude", "rules"))
open(U.stock(new, U.MEMORY_RULES), "w").write("rules\n")
for name, text in (("mine", "my config"), ("old", "- [R-07] write it down")):
    agent = os.path.join(sys.argv[2], name)
    os.makedirs(agent)
    open(os.path.join(agent, "CLAUDE.md"), "w").write(text)
    record = {}
    assert U.memory_rules_missing(agent, new) == (name == "mine"), name
    U.sync_agent_files(agent, new, new, "t", record)
    assert os.path.exists(os.path.join(agent, U.MEMORY_RULES)) == (name == "mine") == bool(record), name
    assert not U.memory_rules_missing(agent, new) and bool(U.memory_rules_left(agent, new, agent)) == (name == "mine"), name
    # the hook list step alone places it too: that is all of the new release an older updater runs
    if name == "mine":
        os.remove(os.path.join(agent, U.MEMORY_RULES))
    U.place_memory_rules(agent, new)
    assert os.path.exists(os.path.join(agent, U.MEMORY_RULES)) == (name == "mine"), name
PY

echo "default-agent: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
