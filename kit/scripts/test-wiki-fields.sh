#!/usr/bin/env bash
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
printf '\n  PASS %d   FAIL %d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
