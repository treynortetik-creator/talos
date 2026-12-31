#!/usr/bin/env bash
# test-settings-merge.sh -- scripts/settings-merge.py: adds missing hook registrations, touches nothing else.
export PYTHONDONTWRITEBYTECODE=1
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
talos_test_python
SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
A="$SB/agent"; mkdir -p "$A/.claude" "$A/templates/dot-claude" "$A/hooks" "$A/scripts"
cp "$KIT/templates/dot-claude/settings.json" "$A/templates/dot-claude/settings.json"
cp "$KIT/scripts/settings-merge.py" "$A/scripts/"; cp "$KIT"/hooks/*.py "$KIT"/hooks/*.sh "$A/hooks/"
python3 - "$A" <<'PY'
import json, sys
A = sys.argv[1]
t = json.load(open(A + "/templates/dot-claude/settings.json"))
old = {"autoMemoryEnabled": False, "permissions": {"allow": ["Bash(git status:*)"], "deny": ["Read(./.env)"]},
       "enabledPlugins": {"imessage@claude-plugins-official": True},
       "hooks": {"SessionStart": [t["hooks"]["SessionStart"][0],
                                  {"matcher": "startup", "hooks": [{"type": "command", "command": "python3 /abs/chronos/hooks/chronos-session-start.py"}]}],
                 "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "echo mine"}]}] + [e for e in t["hooks"]["UserPromptSubmit"] if "channel-debt" in e["hooks"][0]["command"]]}}
json.dump(old, open(A + "/.claude/settings.json", "w"), indent=2)
PY
cp "$A/.claude/settings.json" "$SB/before.json"
(cd "$A" && python3 scripts/settings-merge.py) >/dev/null || no "dry run failed"
cmp -s "$A/.claude/settings.json" "$SB/before.json" && ok || no "dry run changed the file"
out="$(cd "$A" && python3 scripts/settings-merge.py --apply 2>&1)"; rc=$?
[ "$rc" = 0 ] && ls "$A/.claude"/settings.json.bak-* >/dev/null 2>&1 && ok || no "apply failed or took no backup" "$out"
python3 - "$A" "$SB/before.json" <<'PY' && ok || no "the merge changed something it must not touch, or lost a hook"
import json, sys
A = sys.argv[1]
new, old = json.load(open(A + "/.claude/settings.json")), json.load(open(sys.argv[2]))
t = json.load(open(A + "/templates/dot-claude/settings.json"))
assert new["permissions"] == old["permissions"] and new["enabledPlugins"] == old["enabledPlugins"] and new["autoMemoryEnabled"] is False
assert new["hooks"]["SessionStart"][:2] == old["hooks"]["SessionStart"], "existing entries reordered or edited"
assert any("echo mine" in h["command"] for e in new["hooks"]["UserPromptSubmit"] for h in e["hooks"]), "the user's own hook was lost"
assert any("chronos-session-start" in h["command"] for e in new["hooks"]["SessionStart"] for h in e["hooks"]), "the Chronos hook was lost"
import re
def scripts(d):
    return {(ev, re.search(r"hooks/([\w.-]+\.(?:py|sh))", h["command"]).group(1)) for ev, es in d["hooks"].items() for e in es for h in e["hooks"] if "hooks/" in h["command"] and "$CLAUDE_PROJECT_DIR" in h["command"]}
assert scripts(t) <= scripts(new), scripts(t) - scripts(new)
assert "PreCompact" in new["hooks"]
PY
printf '{ not json' > "$A/.claude/settings.json"; out="$(cd "$A" && python3 scripts/settings-merge.py --apply 2>&1)"; rc=$?
{ [ "$rc" = 1 ] && <<<"$out" grep -q 'not valid JSON' && [ "$(cat "$A/.claude/settings.json")" = '{ not json' ]; } && ok || no "invalid JSON was not left alone" "$out"
echo "  settings-merge: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
