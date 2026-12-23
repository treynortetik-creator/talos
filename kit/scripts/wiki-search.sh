#!/usr/bin/env bash
# wiki-search.sh -- grep your wiki without fooling yourself.
#
# WHY THIS EXISTS: your CLAUDE.md already says "a zero result is a claim about your
# search term, not about the world -- try two or three phrasings before you say there
# is nothing on it." That is a rule a tired agent skips. This script DOES the phrasings,
# so the discipline is the default instead of the intention.
#
# It also refuses to return a bare zero. Every empty answer says what was searched,
# how much of it, and what to try next -- because "no results" and "your search is
# broken" look identical otherwise, and only one of them means the fact doesn't exist.
#
# Usage:  scripts/wiki-search.sh "<term>" [wiki-dir]
set -uo pipefail
_tp="$(cd "$(dirname "$0")" && pwd)/_talos_py.sh"; [ ! -f "$_tp" ] || { . "$_tp"; talos_use_python; talos_use_git; }   # python3 and git by path, never the Apple stubs

TERM_RAW="${1:-}"
WIKI="${2:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
AGENT_DIR="$(python3 "$HERE/_agent_root.py" "$0" 1 2>/dev/null)" || AGENT_DIR="$(cd "$HERE/.." && pwd)"
if [ -z "$WIKI" ]; then
  # the default wiki folder: wiki/ (layout 1, exactly as always), or the layout-2 agent's memory/wiki/ (relative when we are in
  # the agent folder, as the layout-1 default is)
  WIKI=wiki
  if grep -qiE $'^(\xef\xbb\xbf)?[[:space:]]*layout' "$AGENT_DIR/.talos-version" 2>/dev/null; then      # only then is a resolver needed
    [ -f "$HERE/_talos_layout.py" ] || { echo "! $AGENT_DIR/.talos-version has a layout line but $HERE/_talos_layout.py is missing: refusing to guess where the wiki is"; exit 2; }
    _w="$(python3 "$HERE/_talos_layout.py" "$AGENT_DIR" wiki)" || exit 2
    if [ "$_w" != "$AGENT_DIR/wiki" ]; then
      if [ "$(pwd -P)" = "$(cd "$AGENT_DIR" && pwd -P)" ]; then WIKI="${_w#"$AGENT_DIR"/}"; else WIKI="$_w"; fi
    fi
  fi
fi
[ -z "$TERM_RAW" ] && { echo "usage: $0 \"<term>\" [wiki-dir]"; exit 2; }

if [ ! -d "$WIKI" ]; then
  echo "! no such directory: $WIKI"
  echo "  This is a BROKEN SEARCH, not an empty result. Run from your agent folder,"
  echo "  or pass the wiki path as the second argument."
  exit 2
fi

# Hidden folders (.trash/, .obsidian/) and a personal/ folder (private vault) are not searchable knowledge.
# Shipped fixtures are not knowledge. Until HOMEWORK day 13 deletes wiki/examples/, a
# search for a name that appears only in a fixture would otherwise answer "1 note matched"
# and hand back an invented person as if the user had written them. (TALOS-14, 2026-08-26.)
# Only the shipped folder is left out, wiki/examples/ (memory/wiki/examples/ on layout 2), and the generated memory/briefs/:
# the rule of scripts/memory/corpus.py, so this search and recall.py agree. An examples/ or briefs/ folder the owner made
# anywhere else is searched (#2312). personal/ and hidden folders are left out at every depth.
# Compared as folders (-samefile) or by NAME, never by path text: a trailing slash or a glob character ([work], *, ?) in the
# wiki path cannot make an exclusion miss. -type f also leaves out symlinked notes, which could point into personal/.
LEFT_OUT=()
leave_out() {      # leave_out <parent folder> <name>: that folder directly inside the parent, in any capitalisation
  local d
  [ -d "$1" ] || return 0
  while IFS= read -r -d '' d; do LEFT_OUT+=(-o -samefile "$d"); done \
    < <(find "$1/" -mindepth 1 -maxdepth 1 -type d -iname "$2" -print0 2>/dev/null)
}
# the agent folder the wiki path lies in: it, or the nearest folder above it, that holds .talos-version or is this agent
# (or this agent's wiki, which can be a link to a folder kept somewhere else)
WIKI_ABS="$(cd "$WIKI" >/dev/null 2>&1 && pwd -P)" || { echo "! cannot open $WIKI: this is a BROKEN SEARCH, not an empty result. Check that you may read that folder."; exit 2; }
IN_AGENT="$WIKI_ABS"
until [ -f "$IN_AGENT/.talos-version" ]; do
  if [ "$IN_AGENT" -ef "$AGENT_DIR" ] || [ "$IN_AGENT" -ef "$AGENT_DIR/wiki" ] || [ "$IN_AGENT" -ef "$AGENT_DIR/memory/wiki" ]; then
    IN_AGENT="$AGENT_DIR"; break
  fi
  [ "$IN_AGENT" = / ] && { IN_AGENT=""; break; }
  IN_AGENT="$(dirname "$IN_AGENT")"
done
# in no agent folder: a wiki kept somewhere else, so the path given is the wiki itself (or the folder that holds it)
[ -n "$IN_AGENT" ] || { leave_out "$WIKI_ABS" examples; IN_AGENT="$WIKI_ABS"; }
for d in "$IN_AGENT" "$AGENT_DIR"; do
  leave_out "$d/wiki" examples
  leave_out "$d/memory/wiki" examples
  leave_out "$d/memory" briefs
done
# ${LEFT_OUT[@]+...}: an empty list is an "unbound variable" to the Mac's bash 3.2 under set -u
FIND_NOTES() { find "$WIKI" -mindepth 1 \( -type d \( -name '.*' -o -iname personal ${LEFT_OUT[@]+"${LEFT_OUT[@]}"} \) -prune \) -o \
                 \( -type f -name '*.md' ! -name '_*' ! -name 'README.md' -print \) 2>/dev/null; }
NOTES=$(FIND_NOTES | wc -l | tr -d ' ')
if [ "$NOTES" -eq 0 ]; then
  echo "! $WIKI contains no notes yet."
  echo "  Nothing has been written, so this says nothing about the topic."
  exit 2
fi

# --- build the variants the rule asks a human to try -----------------------------
lower=$(printf '%s' "$TERM_RAW" | tr '[:upper:]' '[:lower:]')
variants=("$lower")
add() { case " ${variants[*]} " in *" $1 "*) ;; *) variants+=("$1");; esac; }
add "$(printf '%s' "$lower" | tr ' ' '-')"      # two words -> kebab
add "$(printf '%s' "$lower" | tr '-' ' ')"      # kebab -> two words
add "$(printf '%s' "$lower" | tr '_' ' ')"
case "$lower" in
  *ies) add "${lower%ies}y" ;;
  *s)   add "${lower%s}" ;;
  *)    add "${lower}s" ;;
esac

hits=""; tried=""
for v in "${variants[@]}"; do
  [ -z "$v" ] && continue
  tried="$tried\"$v\" "
  # -F: the terms are literal words, not patterns. Without it a term containing . or *
  # silently over-matches and the "N notes matched" count is a lie. (Review 2026-08-26.)
  found=$(FIND_NOTES | tr '\n' '\0' | xargs -0 grep -ilF -- "$v" 2>/dev/null || true)
  [ -n "$found" ] && hits="$hits$found"$'\n'
done
hits=$(printf '%s' "$hits" | grep -v '^$' | sort -u)

if [ -n "$hits" ]; then
  n=$(printf '%s\n' "$hits" | grep -c .)
  echo "$n note(s) matched (searched $NOTES notes; tried $tried):"
  printf '%s\n' "$hits" | sed 's/^/  /'
  exit 0
fi

# --- the whole point: an empty answer that explains itself ------------------------
echo "NO MATCH -- and here is exactly what that does and does not mean."
echo
echo "  Searched : $NOTES notes in $WIKI"
echo "  Variants : $tried"
echo "  Verdict  : the search RAN and the wiki is NOT empty, so this is a real"
echo "             absence for these terms -- not a broken tool."
echo
echo "  🔴 It is still a claim about your SEARCH TERMS, not about the world."
echo "  Before telling anyone there is nothing on this, try:"
echo "    1. a synonym or the other side of the concept (vendor vs supplier, churn vs retention)"
echo "    2. a person or project name involved, instead of the topic"
echo "    3. grep the index for a neighbour:  grep -i \"<related>\" $WIKI/_index.md"
echo "    4. walk the graph: open the closest note and follow its [[links]]"
echo
echo "  If those also come back empty, say so as: \"I searched N notes for X, Y and Z"
echo "  and found nothing\" -- never as \"there is nothing about that.\""
exit 1
