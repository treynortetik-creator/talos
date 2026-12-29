#!/usr/bin/env bash
# test-recall-entity.sh -- the entity arm and the search lock of scripts/recall.py (B66 #9).
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
export XDG_DATA_HOME="$SB/xdg" XDG_STATE_HOME="$SB/state"
export TZ=UTC TALOS_RECALL_TODAY=2026-06-15 TALOS_RG=/nonexistent/rg TALOS_RECALL_RERANK=0 TALOS_NO_GAPLOG=1
unset RECALL_ENTITY RECALL_ENTITY_WEIGHT RECALL_LOCK_WAIT CLAUDE_PROJECT_DIR

jget() { python3 -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))' "$1" 2>&1; }   # the expression is a literal in this file

mkagent() {   # $1 = dir. An agent folder with the search scripts, the hooks and the gazetteer builder in it
  local F="$1"; rm -rf "$F"; mkdir -p "$F/scripts/memory" "$F/hooks" "$F/wiki/concepts" "$F/wiki/personal" "$F/memory"
  cp "$KIT/scripts/recall.py" "$KIT/scripts/wiki-gazetteer.py" "$F/scripts/"; cp "$KIT"/scripts/memory/*.py "$F/scripts/memory/"
  cp "$KIT"/hooks/*.py "$F/hooks/"
}
note() {   # $1 = agent dir, $2 = relative path, $3 = extra frontmatter lines (may be empty), $4 = body
  local f="$1/$2"; mkdir -p "$(dirname "$f")"
  { printf -- '---\ntitle: Note\n'; [ -n "$3" ] && printf '%b\n' "$3"; printf -- '---\n%s\n' "$4"; } > "$f"
  touch -t 202001010000 "$f"
}
entity_note() {   # $1 = agent dir: an entity with an alias, and notes that link to it (2 links, 1 link, none)
  note "$1" wiki/concepts/orrery-atlas.md 'title: Orrery Atlas\naliases: [zeph]\ndescription: the atlas project' "The atlas keeps star charts. Also called zeph."
  note "$1" wiki/concepts/linker-two.md '' "Charts are in [[orrery-atlas]] and again [[orrery-atlas|the atlas]]."
  note "$1" wiki/concepts/linker-one.md '' "One pointer to [[orrery-atlas]] only."
  note "$1" wiki/concepts/unrelated.md '' "Nothing about charts here, just bread."
}
gaz() { ( cd "$1" && python3 scripts/wiki-gazetteer.py >/dev/null 2>&1 ); }   # builds the gazetteer into the state folder
gaz_path() { ( cd "$1" && python3 -c 'import sys; sys.path.insert(0,"hooks"); import _talos_common as C; print(C.state_dir() + "/gazetteer.json")' ); }
RA() { ( cd "$F" && python3 scripts/recall.py "$@" 2>&1 ); }
via_of() { jget '[(r["file"].split("/")[-1], "+".join(r["via"])) for r in d["results"]]' ; }

# ====================================================================== the entity arm: order, tags, weight
F="$SB/ent"; mkagent "$F"; entity_note "$F"; gaz "$F"
on="$(RA "zeph" --json)"; off="$(RECALL_ENTITY=0 RA "zeph" --json)"
[ "$(jget '[r["file"].split("/")[-1] for r in d["results"]]' <<<"$on")" = "['orrery-atlas.md', 'linker-two.md', 'linker-one.md']" ] \
  && ok "entity: the entity note comes first, then its linkers, most links first" || no "entity order wrong" "$(via_of <<<"$on")"
[ "$(jget '[r["via"] for r in d["results"]]' <<<"$on")" = "[['entity', 'lexical'], ['entity'], ['entity']]" ] \
  && ok "entity: each hit is tagged entity (the entity note also by the keyword arm)" || no "entity tags wrong" "$(via_of <<<"$on")"
[ "$(jget '[r["file"].split("/")[-1] for r in d["results"]]' <<<"$off")" = "['orrery-atlas.md']" ] \
  && ok "entity: with the arm off the linkers are not found (the arm adds them)" || no "arm off still finds linkers" "$(via_of <<<"$off")"
o="$(RA "who is Orrery Atlas" --json)"
[ "$(jget 'd["results"][0]["file"]' <<<"$o")" = "wiki/concepts/orrery-atlas.md" ] && ok "entity: a title spelled out resolves like an alias" || no "title form not resolved" "$o"
P="$SB/priv"; mkagent "$P"; entity_note "$P"
note "$P" wiki/personal/vault-zorp.md 'title: Zorp\naliases: [zorp]' "A private vault note about zorp."
note "$P" wiki/personal/links-atlas.md '' "A private note that links [[orrery-atlas]] and [[orrery-atlas]] and [[orrery-atlas]]."
note "$P" wiki/examples/sample-quux.md 'title: Quux\naliases: [quux]' "A made-up example note about quux."
mkdir -p "$P/wiki/Personal"; note "$P" wiki/Personal/caps-vault.md 'title: Vexil\naliases: [vexil]' "A vault note about vexil."
gaz "$P"; GP="$(gaz_path "$P")"
python3 - "$GP" <<'PY'
import json, sys
p = sys.argv[1]; g = json.load(open(p))
for rel, key in (("wiki/personal/vault-zorp.md", "zorp"), ("wiki/examples/sample-quux.md", "quux"), ("wiki/Personal/caps-vault.md", "vexil")):
    g["notes"].append({"p": rel, "t": key.title(), "d": "", "ty": "x", "e": 1, "pe": 0})
    g["alias"][key] = [len(g["notes"]) - 1]
json.dump(g, open(p, "w"))
PY
F="$P"
for w in zorp quux vexil; do
  o="$(RA "$w" --json)"
  [ "$(jget 'len([r for r in d["results"] if "entity" in r["via"]])' <<<"$o")" = 0 ] && ! <<<"$o" grep -q 'personal\|Personal\|examples/sample' \
    && ok "private: a gazetteer entry for a vault or example note ('$w') returns nothing from it" || no "private note returned for '$w'" "$(via_of <<<"$o")"
done
o="$(RA "zeph" --json)"
! <<<"$o" grep -q 'links-atlas' && [ "$(jget 'len(d["results"])' <<<"$o")" = 3 ] && ok "private: a vault note that links to the entity is not a linker" || no "vault linker returned" "$(via_of <<<"$o")"
# a gazetteer path that walks out of the folder or through a link is refused as the reflex refuses it
mkdir -p "$SB/outside"; printf -- '---\ntitle: Out\n---\nzeph outside\n' > "$SB/outside/out.md"; ln -s "$SB/outside" "$P/wiki/concepts/linkdir"
python3 - "$GP" <<'PY'
import json, sys
p = sys.argv[1]; g = json.load(open(p))
for rel, key in (("wiki/concepts/linkdir/out.md", "linkout"), ("../outside/out.md", "dotsout")):
    g["notes"].append({"p": rel, "t": key, "d": "", "ty": "x", "e": 1, "pe": 0}); g["alias"][key] = [len(g["notes"]) - 1]
json.dump(g, open(p, "w"))
PY
for w in linkout dotsout; do
  o="$(RA "$w" --json)"; [ "$(jget 'len([r for r in d["results"] if "entity" in r["via"]])' <<<"$o")" = 0 ] && ok "private: an entry through a link or a '..' ('$w') is refused like the reflex refuses it" || no "path outside the folder returned for '$w'" "$o"
done
LF="$SB/lock"; mkagent "$LF"; entity_note "$LF"; gaz "$LF"; F="$LF"
o="$(RA "zeph" --json)"
[ "$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$LF/.index/recall.lock")" = 0o600 ] && ok "lock: .index/recall.lock is created with mode 0600" || no "lock file mode wrong"
[ "$(jget 'len(d["results"])' <<<"$o")" -ge 1 ] && ok "lock: an uncontended search is unchanged" || no "uncontended search broke" "$o"

# a symlinked lock file is never followed (and never written through)
rm -f "$LF/.index/recall.lock"; printf 'keep' > "$SB/victim"; chmod 644 "$SB/victim"; ln -s "$SB/victim" "$LF/.index/recall.lock"
out="$( cd "$LF" && python3 scripts/recall.py "zeph" --json 2>"$SB/err" )"; rc=$?
[ "$rc" = 0 ] && [ "$(jget 'len(d["results"])' <<<"$out")" -ge 1 ] && ok "lock: a symlinked lock file does not stop the search" || no "symlinked lock broke the search" "rc=$rc"
[ "$(cat "$SB/victim")" = keep ] && [ "$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))' "$SB/victim")" = 0o644 ] && [ -L "$LF/.index/recall.lock" ] \
  && ok "lock: the link's target is not opened, written or re-moded" || no "the symlink target was touched"
echo
echo "recall-entity: PASS $PASS FAIL $FAIL"
[ "$FAIL" = 0 ]
