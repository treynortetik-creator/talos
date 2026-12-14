#!/usr/bin/env bash
# test-wiki-fields.sh -- the note-field warnings in scripts/wiki-lint.py: `description:`, `verified:`, `superseded_by:` and
# `supersedes:`. They are WARNINGS only, so a wiki that predates the fields still lints with 0 errors; a note that is
# right produces none. Also: the README template names every field, and the notes the kit ships carry a description.
# Throwaway wiki in a temp dir; nothing real is read.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
T="$(mktemp -d)" || exit 2
case "$T" in /*/*) ;; *) echo "suspicious temp dir '$T'" >&2; exit 2 ;; esac
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok() { printf '  PASS  %s\n' "$1"; pass=$((pass+1)); }
no() { printf '  FAIL  %s\n' "$1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/        /'; fail=$((fail+1)); }

W="$T/wiki"
# note NAME [extra frontmatter lines...]: a valid note, two links out, stored as $W/NAME.md
note() {
  local n="$1"; shift
  { printf -- '---\ntitle: Note %s\ntype: concept\ncreated: 2026-01-01\nupdated: 2026-01-02\nstatus: living\n' "$n"
    for l in "$@"; do printf '%s\n' "$l"; done
    printf -- '---\n# %s\nSee [[hub-a]] and [[hub-b]].\n' "$n"; } > "$W/$n.md"
}
fresh() {
  rm -rf "$W"; mkdir -p "$W"
  for h in hub-a hub-b; do
    printf -- '---\ntitle: %s\ntype: concept\ncreated: 2026-01-01\nupdated: 2026-01-02\nstatus: living\ndescription: A hub for the tests.\n---\n# %s\nSee [[hub-b]] [[hub-a]] [[_index]].\n' "$h" "$h" > "$W/$h.md"
  done
  printf '# Index\n- [[hub-a]]\n- [[hub-b]]\n' > "$W/_index.md"
}
lint() { OUT="$(python3 "$KIT/scripts/wiki-lint.py" "$W" 2>&1)"; RC=$?; }
# has NAME-FRAGMENT: the NOTE FIELDS section names this note and text
fields() { printf '%s\n' "$OUT" | sed -n '/^NOTE FIELDS/,/^$/p'; }
expect_warn() {   # TITLE NOTE NEEDLE
  lint
  if fields | grep -q "$2: .*$3" && [ "$RC" -eq 0 ]; then ok "$1"; else no "$1 (rc=$RC)" "$(fields)"; fi
}
# the same, but the run may also carry the older dead-link ERROR (a [[link]] in frontmatter is a link to the old check)
expect_warn_any() {
  lint
  if fields | grep -q "$2: .*$3"; then ok "$1"; else no "$1 (rc=$RC)" "$(fields)"; fi
}
expect_none() {   # TITLE
  lint
  if grep -q '^NOTE FIELDS[^:]*: 0$' <<<"$OUT" && [ "$RC" -eq 0 ]; then ok "$1"; else no "$1 (rc=$RC)" "$(fields)"; fi
}

fresh; note good 'description: One line about the subject, with dates like 2026-01-02.' 'source: [[hub-a]]' 'verified: 2026-02-03' 'aliases: [Gizmo Cat]'
expect_none "a note with every new field in order produces no field warning"

fresh; note nodesc
expect_warn "no description: warns, and does not fail the run" nodesc "no description"
fresh; note emptydesc 'description:'
expect_warn "an empty description: warns" emptydesc "empty"
fresh; note emptyq 'description: ""'
expect_warn "a quoted empty description: warns" emptyq "empty"

fresh; note colon 'description: Plan: the next step'
expect_warn "an unquoted ': ' in the description warns" colon "':'"
fresh; note trail 'description: ends with a colon:'
expect_warn "a description ending in a colon warns" trail "':'"
fresh; note hash 'description: the plan #3 for later'
expect_warn "an unquoted ' #' in the description warns" hash "'#'"
fresh; note lead 'description: [[hub-a]] is the hub'
expect_warn "a description starting with [[ warns" lead "starts with"
fresh; note multi 'description: first half' '  second half'
expect_warn "a description that continues on the next line warns" multi "more than one line"
fresh; note folded 'description: >' '  folded text'
expect_warn "a folded block description warns" folded "more than one line"

fresh; note q1 'description: "Plan: the next step # three"' 
note q2 "description: '[[hub-a]]: quoted'"
note okhash 'description: C#-style names and a:b ratios are fine'
expect_none "quoted values, and a '#' or ':' with no space around it, are not flagged"

fresh; note badver 'description: Fine.' 'verified: 03/02/2026'
expect_warn "verified: not YYYY-MM-DD warns, and is not an error" badver "verified: 03/02/2026"
fresh; note okver 'description: Fine.' 'verified: 2026-02-03'
expect_none "verified: YYYY-MM-DD is accepted"

fresh; printf -- '---\ntitle: Old\ntype: concept\ncreated: 2026-01-01\nupdated: 2026-01-02\nstatus: superseded\ndescription: Replaced.\n---\n# Old\n[[hub-a]] [[hub-b]]\n' > "$W/old.md"
expect_warn "status: superseded with no superseded_by: warns" old "no superseded_by"
fresh; note old 'description: Replaced.' 'superseded_by: [[hub-a]]'; perl -pi -e 's/^status: living/status: superseded/' "$W/old.md"
expect_none "status: superseded with a real superseded_by: is clean"

fresh; note p1 'description: Fine.' 'superseded_by: missing-one'
expect_warn "superseded_by: naming no note warns, and does not fail the run" p1 "missing-one"
fresh; note p2 'description: Fine.' 'supersedes: [[missing-two|label]]'
expect_warn_any "supersedes: naming no note warns (piped label resolved)" p2 "missing-two"
fresh; note p3 'description: Fine.' 'supersedes: hub-a.md'
expect_none "a bare filename (with .md) resolves like a link"
fresh; note p4 'description: Fine.' 'supersedes: [[hub-a]]' 'superseded_by: [[hub-b|Hub B]]'
expect_none "both fields naming real notes, with a label, are clean"

fresh; note l1 'description: Fine.' 'supersedes:' '  - [[hub-a]]' '  - [[nope-a]]'
expect_warn_any "a block list in supersedes: is read, and its unresolved entry warns" l1 "nope-a"
lint; n="$(fields | grep -c 'hub-a')"; [ "$n" -eq 0 ] && ok "the resolvable entry of that list is not reported" || no "hub-a wrongly reported"
fresh; note l2 'description: Fine.' 'superseded_by: [[hub-a]], [[nope-b]]'
expect_warn_any "a comma list in superseded_by: warns about the unresolved one" l2 "nope-b"
fresh; note l3 'description: Fine.' 'superseded_by: [hub-a, hub-b]'
expect_none "an inline list of real notes is clean"
fresh; note l4 'description: Fine.' 'supersedes:' '  - hub-a' '  - hub-b'
expect_none "a block list of real notes is clean"

# column-0 block lists (what PyYAML dumps) are read like indented ones, and stop at the next key
fresh; note c1 'description: Fine.' 'supersedes:' '- [[hub-a]]' '- [[nope-c]]' 'aliases: [Gizmo]'
expect_warn_any "a column-0 block list in supersedes: is read, and its unresolved entry warns" c1 "nope-c"
fresh; note c2 'description: Fine.' 'superseded_by:' '- nope-d' 'aliases: [Gizmo]'
expect_warn "a column-0 block list in superseded_by: warns on an unresolved bare name" c2 "nope-d"
fresh; note c3 'description: Fine.' 'supersedes:' '- hub-a' '- hub-b' 'aliases: [Gizmo]'
expect_none "a column-0 block list of real notes is clean, and the next key is not read as an entry"
fresh; note c4 'description: Fine.' 'superseded_by:' '- hub-a'; perl -pi -e 's/^status: living/status: superseded/' "$W/c4.md"
expect_none "status: superseded with a column-0 superseded_by: list is clean"
fresh; note c5 'description: Fine.' 'supersedes:' 'aliases: [Gizmo]'
expect_none "an empty supersedes: followed by another key reads no entries"

# empty markers and trailing comments are not note names
for mark in null Null NULL '~' '""'; do
  fresh; note m1 'description: Fine.' "supersedes: $mark"
  expect_none "supersedes: $mark names no note and draws no warning"
done
fresh; note m2 'description: Fine.' 'superseded_by: null'; perl -pi -e 's/^status: living/status: superseded/' "$W/m2.md"
expect_warn "status: superseded with superseded_by: null still warns it has no replacement" m2 "no superseded_by"
fresh; note m3 'description: Fine.' 'superseded_by: ~'; perl -pi -e 's/^status: living/status: superseded/' "$W/m3.md"
expect_warn "status: superseded with superseded_by: ~ still warns it has no replacement" m3 "no superseded_by"
fresh; note m4 'description: Fine.' 'supersedes: hub-a # the old one'
expect_none "an unquoted trailing comment is not part of the note name"
fresh; note m5 'description: Fine.' 'superseded_by: nope-e # not written yet'
expect_warn "a bare name with a trailing comment is reported without the comment" m5 "\[\[nope-e\]\], which"
fresh; note m6 'description: Fine.' 'supersedes: # nothing yet'
expect_none "a key holding only a comment has no value"
fresh; note m7 'description: Fine.' 'supersedes: [hub-a, hub-b] # both'
expect_none "an inline list followed by a comment is read"

# metas and examples are exempt
fresh; mkdir -p "$W/examples"; printf -- '---\ntitle: Ex\ntype: concept\ncreated: 2026-01-01\nupdated: 2026-01-02\nstatus: living\n---\n# Ex\n' > "$W/examples/ex.md"
printf '# Readme\nNo frontmatter, not a note.\n' > "$W/README.md"
expect_none "a note under examples/ and a README are never asked for a description"

# the template and the shipped notes
for f in 'description:' 'source:' 'verified:' 'superseded_by:' 'supersedes:' 'aliases:'; do
  grep -q "^$f" "$KIT/wiki/README.md" && ok "wiki/README.md template carries $f" || no "wiki/README.md template lacks $f"
done
grep -q 'wiki-gazetteer' "$KIT/wiki/README.md" && ok "README says what reads aliases" || no "README does not name the alias reader"

mkdir -p "$T/seed/wiki/people"; rm -rf "$T/seed"; mkdir -p "$T/seed/wiki"
python3 - "$KIT" "$T/seed/wiki" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("rd", sys.argv[1] + "/scripts/render-default.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
open(sys.argv[2] + "/me.md", "w").write(m.ME_STUB.format(d="2026-01-01"))
PY
W="$T/seed/wiki"; printf '# Index\n- [[me]]\n' > "$W/_index.md"; lint
grep -q '^description: ' "$W/me.md" && ok "the me.md stub the installer writes has a description" || no "me.md stub lacks description"
printf '%s\n' "$OUT" | sed -n '/^NOTE FIELDS/p' | grep -q ': 0$' && ok "that stub lints with no field warning" || no "that stub draws a field warning" "$(fields)"

mkdir -p "$T/ex"; cp "$KIT"/wiki/examples/*.md "$T/ex/"; W="$T/ex"; lint
printf '%s\n' "$OUT" | grep '^NOTE FIELDS' | grep -q ': 0$' && ok "the shipped example notes, treated as real notes, draw no field warning" || no "shipped examples draw field warnings" "$(fields)"

printf '\n  PASS %d   FAIL %d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
