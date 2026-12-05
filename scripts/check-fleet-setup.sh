#!/usr/bin/env bash
# Per-machine setup check: run it on a machine and paste its output into that machine's status file.
#   bash scripts/check-fleet-setup.sh [--repo <dir>]
# Exit 0 = pass, 1 = any problem (one "FAIL: <reason>" line each). The last line is "fleet-setup: PASS" or "fleet-setup: FAIL (<n>)".
# It fails on: the word "fable" in the repo's or the home's Claude instruction, agent and settings files; a missing builder or
# reviewer agent definition; a builder that is not on sonnet or a reviewer that is not on opus. It also prints (never a fail) the
# context cap (CLAUDE_CODE_AUTO_COMPACT_WINDOW: the environment first, then ~/.claude/settings.json "env", else unset) and the
# settings.json "model". It honours HOME and reads no network.
set -u
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) [ $# -ge 2 ] || { echo "FAIL: --repo needs a folder"; exit 1; }; repo="$2"; shift 2 ;;
    *) echo "FAIL: unknown argument: $1"; exit 1 ;;
  esac
done
home="${HOME:-}"
fails=0
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }
# a path as printed: ~/ for the home and repo-relative for the repo, so the output can go into a shared status file
show() {
  case "$1" in
    "$repo"/*) echo "${1#"$repo"/}" ;;
    "$home"/*) echo "~/${1#"$home"/}" ;;
    *) echo "$1" ;;
  esac
}

# 1. the forbidden word, in files that exist
shopt -s nullglob
files=("$repo/CLAUDE.md" "$repo/AGENTS.md" "$repo"/.claude/settings*.json "$repo"/.claude/agents/*.md
  "$home"/.claude/settings*.json "$home/.claude/CLAUDE.md" "$home"/.claude/agents/*.md)
shopt -u nullglob
for f in "${files[@]}"; do
  [ -f "$f" ] || continue
  while IFS= read -r hit; do
    fail "the word \"fable\" at $(show "$f"):${hit%%:*}"
  done < <(grep -n -i 'fable' "$f" 2>/dev/null | cut -c1-200)
done

# 2 and 3. the agent definitions and their models (the YAML frontmatter only: between the first two --- lines)
frontmatter_model() {
  awk 'NR==1 { if ($0 != "---") exit; next } /^---[ \t]*$/ { exit } /^model:/ { sub(/^model:[ \t]*/, ""); gsub(/["\047 \t\r]/, ""); print; exit }' "$1"
}
check_agent() {
  local name="$1" want="$2" f="$home/.claude/agents/$1.md" got
  if [ ! -f "$f" ]; then fail "$(show "$f") is missing"; return; fi
  got="$(frontmatter_model "$f")"
  [ "$got" = "$want" ] || fail "$(show "$f") has model '${got:-none}', want '$want'"
}
check_agent talos-builder sonnet
check_agent talos-reviewer opus

# info: the context cap and the default model
settings="$home/.claude/settings.json"
setting() { # setting <env|model> <key>: a value from settings.json, empty when absent
  [ -f "$settings" ] || return 0
  if command -v jq >/dev/null 2>&1; then
    if [ "$1" = env ]; then jq -r --arg k "$2" '.env[$k] // empty | tostring' "$settings" 2>/dev/null
    else jq -r '.model // empty | tostring' "$settings" 2>/dev/null; fi
  else
    # only the exact key, and only its own string or number value (never another key's)
    grep -oE "\"$2\"[[:space:]]*:[[:space:]]*(\"[^\"]*\"|[0-9]+)" "$settings" | head -1 | sed -E 's/^[^:]*:[[:space:]]*//; s/^"//; s/"$//'
  fi
}
# what gets printed is checked first: a value of the wrong shape prints "unreadable", never the raw text
safe_cap() { case "$1" in "") echo unset ;; *[!0-9]*) echo unreadable ;; *) echo "$1" ;; esac; }
safe_model() {
  local re='^[][A-Za-z0-9._-]+$'
  if [ -z "$1" ]; then echo unset; elif [[ "$1" =~ $re ]]; then echo "$1"; else echo unreadable; fi
}
cap="${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-}"
[ -n "$cap" ] || cap="$(setting env CLAUDE_CODE_AUTO_COMPACT_WINDOW)"
echo "context cap: CLAUDE_CODE_AUTO_COMPACT_WINDOW=$(safe_cap "$cap")"
echo "model: $(safe_model "$(setting model model)")"

if [ "$fails" = 0 ]; then echo "fleet-setup: PASS"; exit 0; fi
echo "fleet-setup: FAIL ($fails)"
exit 1
