#!/usr/bin/env bash
# "Can this land?", in one command, before every handover. Run it in the checkout of the finished commit; it changes no tracked file.
#   scripts/mergeable.sh [<sha>] [--base <ref>]
#     <sha>     default HEAD. It must be what is checked out here, with nothing uncommitted: the tests read the files on disk.
#     --base    where the piece starts (default: the merge base with origin/main). Give it when the piece sits on one not on main yet.
# At the same time: does it fit onto today's main, commit by commit as the landing puts it there (a dry run, no branch is moved); is it
# at most 8 commits; the gate's small checks (gate.sh --checks-only); types once more with tsc; the tests gate.sh --plan --direct names;
# the kit's self-test when the kit changed. The rules are the gate's: none is copied.
# Every red is shown, not only the first. A step this machine cannot do says "not run", never "ok".
# Last line and exit: "MERGEABLE <sha> on <base>" 0; "NOT: <first reason>" 1; "NOT ALL RUN: ..." 3 (nothing red, but steps are missing or ran out of time:
# another machine has to run them); 2 it could not start. A pass is not the gate: the lander still runs that.
# Works from outside the checkout too (a copy of this file): everything else it needs comes from the checkout it is run in.
set -uo pipefail
die() { echo "mergeable: $*" >&2; exit 2; }
SHA="" BASE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE="${2:-}"; [ -n "$BASE" ] || die "--base needs a commit"; shift 2 ;;
    -h | --help) sed -n '2,14p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$SHA" ] || die "one commit at a time"; SHA="$1"; shift ;;
  esac
done
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || die "not in a git checkout"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
[ -f scripts/gate.sh ] && [ -f scripts/gate/group-run.pl ] && [ -f scripts/live-fence.sh ] || die "this checkout has no gate"
SHA="$(git rev-parse -q --verify "${SHA:-HEAD}^{commit}")" || die "no such commit here"
[ "$SHA" = "$(git rev-parse HEAD)" ] || die "${SHA:0:9} is not checked out here (HEAD is $(git rev-parse --short=9 HEAD)): check it out first"
[ -z "$(git status --porcelain)" ] || die "there are uncommitted or new files here: commit them first"
[ -x node_modules/.bin/vitest ] || die "no node_modules here: run pnpm install first"
command -v node >/dev/null 2>&1 && command -v pnpm >/dev/null 2>&1 || die "node or pnpm is not on PATH"

FETCHED=1
{ GIT_TERMINAL_PROMPT=0 perl -e 'alarm shift; exec @ARGV or exit 127' 60 git fetch -q origin main </dev/null; } 2>/dev/null || FETCHED=0
MAIN="$(git rev-parse -q --verify 'origin/main^{commit}')" || die "no origin/main here"
if [ -n "$BASE" ]; then BASE="$(git rev-parse -q --verify "$BASE^{commit}")" || die "no such base here"
else BASE="$(git merge-base "$SHA" "$MAIN")" || die "no merge base with origin/main: give --base"; fi
[ "$BASE" != "$SHA" ] && git merge-base --is-ancestor "$BASE" "$SHA" || die "the base ${BASE:0:9} is not behind ${SHA:0:9}: there is nothing to check"

L="$(mktemp -d "${TMPDIR:-/tmp}/mergeable-XXXXXX")" || die "no temp folder"
T0=$SECONDS LEAVE=""
export NO_COLOR=1 FORCE_COLOR=0 TALOS_LIVE_FENCE_NO_LOCK=1
export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-4}" # it runs beside tsc, the checks and the bridge tests
# several suites at once: the machine's own factor, and never under 2
if [ -z "${TALOS_TEST_TIME_FACTOR:-}" ] && [ -f scripts/talos-machine.sh ]; then
  # shellcheck source=scripts/talos-machine.sh
  . scripts/talos-machine.sh
  cores="$(cores_here)"
  case "$cores" in '' | *[!0-9]* | 0) cores=1 ;; esac
  talos_time_factor "$cores"
  [ "${TALOS_TEST_TIME_FACTOR%%.*}" -ge 2 ] || TALOS_TEST_TIME_FACTOR=2
fi
export TALOS_TEST_TIME_FACTOR="${TALOS_TEST_TIME_FACTOR:-2}"

# ---- one row a step ---------------------------------------------------------------------------------------------------------
# $L/rows/<number>: "<ok | RED | not run><TAB><step><TAB><seconds><TAB><reason>"; the number keeps the table's order
mkdir "$L/rows"
row() { printf '%s\t%s\t%s\t%s\n' "$2" "$3" "$4" "$5" >"$L/rows/$1"; }
# every step that is to run stands here as red before it starts: one that is killed without a word stays red
due() { row "$1" RED "$2" 0 "it ended without a result"; }
# the lines of a log that say what broke, best kind first
# also: the kit's FAIL in colour, and a bridge test file that broke before its first test
BROKE='error TS[0-9]+|^ *(FAIL|×) |^\(fail\)|AssertionError|FAIL.{0,5}  |\.test\.tsx?: exit -?[1-9]'
causes() {
  local re out
  for re in "$BROKE" 'personal|token|test lines:|timing|lint/|format ' 'REFUSED|[Ee]rror' '.'; do
    out="$(LC_ALL=C grep -aE -- "$re" "$1" | cut -c1-200 | awk '!seen[$0]++' | head -6)"
    [ -z "$out" ] || { printf '%s\n' "$out"; return; }
  done
}
# run <number> <step> <command...>: with a time limit, inside the live-install fence, niced; its whole output in $L/<number>.log
CHILD=""
run() {
  local n="$1" name="$2" t=$SECONDS rc
  shift 2
  nice -n 10 perl scripts/gate/group-run.pl "${MERGEABLE_LIMIT:-900}" bash scripts/live-fence.sh -- "$@" >"$L/$n.log" 2>&1 </dev/null &
  CHILD=$!
  wait "$CHILD"
  rc=$?
  CHILD=""
  if [ "$rc" = 0 ]; then row "$n" ok "$name" "$((SECONDS - t))" ""
  elif [ "$rc" = 142 ] && ! LC_ALL=C grep -qaE "$BROKE|[1-9][0-9]* failed" "$L/$n.log"; then
    # the clock says nothing about the change: never a pass, but no red either
    row "$n" "not run" "$name" "$((SECONDS - t))" "stopped at the time limit, nothing red until then: a busy machine or a test that hangs; run it again"
  else row "$n" RED "$name" "$((SECONDS - t))" "$(causes "$L/$n.log" | head -1 | tr '\t' ' ')"; fi
}
LANES=()
stop() { trap - INT TERM; kill "${LANES[@]+"${LANES[@]}"}" 2>/dev/null; wait; echo "NOT: stopped by hand"; exit 1; }
trap stop INT TERM
lane() { # lane <function>: in the background; stopped, it stops the command it is running
  ( trap '[ -z "$CHILD" ] || { kill "$CHILD"; wait "$CHILD"; }; exit 143' TERM; trap '' INT; "$1" ) &
  LANES+=($!)
}

# ---- what it is -------------------------------------------------------------------------------------------------------------
git diff --name-only --no-renames "$BASE" "$SHA" >"$L/files" || die "git diff failed"
hits() { grep -E "$1" "$L/files" | paste -sd' ' -; }
commits="$(git rev-list --count "$BASE..$SHA")"
prot="$(git show "$BASE:docs/protected-paths.txt" 2>/dev/null | awk 'FNR == NR { sub(/\r$/, ""); sub(/\/*$/, ""); if ($0 != "" && $0 !~ /^#/) p[tolower($0)]; next }
  { f = tolower($0); for (x in p) if (f == x || index(f, x "/") == 1) { print; break } }' - "$L/files" | paste -sd' ' -)"
git cat-file -e "$BASE:docs/protected-paths.txt" 2>/dev/null || prot="NOT KNOWN (no docs/protected-paths.txt at the base)"
kit="$(hits '^kit/' | cut -c1-1)"
numbers="$(hits '^(kit/VERSION|scripts/test-lines\.txt)$')"

# does it fit onto today's main? The landing rebases, so each commit is put onto the result of the one before it. In git's object store
# only: no checkout, no branch moved.
fits() {
  local c tip="$MAIN" out rc
  ! git merge-base --is-ancestor "$MAIN" "$SHA" || return 0 # main has not moved since: nothing to join
  git rev-list --reverse --topo-order "$MAIN..$SHA" >"$L/commits" 2>"$L/1.log" || return 2
  while read -r c; do
    [ "$(git rev-list --parents -n 1 "$c" | wc -w)" -eq 2 ] || { WHY="${c:0:9} is a merge commit"; return 1; }
    out="$(git merge-tree --write-tree --name-only --no-messages --merge-base="$c^" "$tip" "$c" 2>"$L/1.log")"
    rc=$?
    [ "$rc" -le 1 ] || return 2
    [ "$rc" = 0 ] || { WHY="${c:0:9} clashes in: $(printf '%s\n' "$out" | sed 1d | paste -sd' ' -)"; return 1; }
    tip="$(git -c user.name=mergeable -c user.email=mergeable@localhost commit-tree -p "$tip" -m try "$out" 2>"$L/1.log")" || return 2
  done <"$L/commits"
}
WHY=""
fits
case $? in
  0) if [ "$FETCHED" = 1 ]; then row 1 ok "fits onto main ${MAIN:0:9}" 0 ""; else row 1 "not run" "fits onto main" 0 "no fetch: only the main known here (${MAIN:0:9}) was tried, and it fits"; fi ;;
  1) row 1 RED "fits onto main ${MAIN:0:9}" 0 "$WHY" ;;
  *) row 1 "not run" "fits onto main" 0 "git could not try it (git 2.40 or newer?): $(head -1 "$L/1.log")" ;;
esac
[ "$commits" -le 8 ] || row 10 RED "size" 0 "$commits commits; a landing holds at most 8: split it"

# ---- which tests: the gate's own plan ---------------------------------------------------------------------------------------
# A step on its own line, its files or projects below it, each after a tab.
bash scripts/gate.sh --plan --direct --base "$BASE" >"$L/plan" 2>"$L/2.log"
planned=$?
grep -qx typecheck "$L/plan" || planned=1 # a plan always names the type check: an empty one is no plan
under() { awk -v want="$1" '/^\t/ { if (on) print substr($0, 2); next } { on = ($0 == want) }' "$L/plan"; }
has() { grep -qx -- "$1" "$L/plan"; }
swift="$(sed -n 's/^swift build (\(.*\))$/\1/p; s/^swift parse (\(.*\))$/\1/p' "$L/plan" | sort -u | paste -sd' ' -)"
under vitest >"$L/vitest"
under vitest-project >"$L/projects"
under bun >"$L/bun"
if [ "$planned" = 0 ]; then
  row 2 ok "the gate's plan" 0 ""
  ! has bun-all || row 90 "not run" "the whole bridge suite" 0 "the plan asks for it; it belongs to the landing gate"
  ! has vitest-all || row 93 "not run" "every Vitest project" 0 "the plan asks for it; it belongs to the landing gate"
  ! has contract || row 91 "not run" "the bridge contract suite" 0 "it belongs to the landing gate"
  # a step of the plan that nothing here runs or names: said, so a new one is never lost
  known='fast|full-gate: .*|direct|typecheck|nyx-typecheck|lint|notices|personal|size|retries|timing|pre-land'
  other="$(grep -vE $'^\t' "$L/plan" | grep -vxE "$known"'|vitest|vitest-project|vitest-all|bun|bun-all|contract|swift (build|parse) \(.*\)' | paste -sd, -)"
  [ -z "$other" ] || row 94 "not run" "$other" 0 "the plan names it, and this script does not run it"
else row 2 RED "the gate's plan" 0 "$(causes "$L/2.log" | head -1)"; fi
[ -z "$swift" ] || row 92 "not run" "Swift ($swift)" 0 "a Mac builds and tests it"

# ---- the lanes --------------------------------------------------------------------------------------------------------------
# the Vitest files to run: a direct plan names test files (those of a suite that runs whole are left out), any other the changed files
how=(related --run)
if has direct; then
  how=(run)
  ! grep -qx web "$L/projects" || LEAVE='^apps/web/'
  ! grep -qx protocol "$L/projects" || LEAVE="${LEAVE:+$LEAVE|}^packages/protocol/"
fi
grep -vE "${LEAVE:-^$}" "$L/vitest" >"$L/vitest-files"
CHECKS="small checks (types, lint, private words, limits)"
SUITES="whole suites: $(paste -sd' ' - <"$L/projects")"
FILES="tests of the change ($(wc -l <"$L/vitest-files" | tr -d ' ') files)"
BRIDGE="bridge tests of the change ($(wc -l <"$L/bun" | tr -d ' ') files)"
due 3 "$CHECKS"
due 4 "types with tsc"
[ -z "$kit" ] || due 5 "the kit's self-test"
if [ "$planned" = 0 ]; then
  [ ! -s "$L/projects" ] || due 6 "$SUITES"
  [ ! -s "$L/vitest-files" ] || due 7 "$FILES"
  [ ! -s "$L/bun" ] || due 80 "$BRIDGE"
fi

checks() { run 3 "$CHECKS" bash scripts/gate.sh --checks-only --base "$BASE"; }
types() {
  run 4 "types with tsc" env TALOS_TYPECHECK=tsc pnpm -s typecheck
  [ -z "$kit" ] || run 5 "the kit's self-test" env TALOS_SELF_TEST_SUITES=skip bash kit/scripts/self-test.sh
}
vitests() {
  local x args=()
  if [ -s "$L/projects" ]; then
    while read -r x; do args+=(--project "$x"); done <"$L/projects"
    run 6 "$SUITES" env CI=true pnpm exec vitest run "${args[@]}"
  fi
  [ -s "$L/vitest-files" ] || return 0
  args=()
  while IFS= read -r x; do args+=("$x"); done <"$L/vitest-files"
  run 7 "$FILES" env CI=true pnpm exec vitest "${how[@]}" "${args[@]}"
}
bridge() {
  [ -s "$L/bun" ] || return 0
  if ! command -v bun >/dev/null 2>&1; then row 80 "not run" "$BRIDGE" 0 "no bun on this machine"; return 0; fi
  sed 's#^apps/bridge/##' "$L/bun" >"$L/bun-files"
  # shellcheck disable=SC2016
  run 80 "$BRIDGE" env CI=true bash -c 'cd apps/bridge && exec bun run scripts/test-parallel.ts --jobs 4 --files "$0"' "$L/bun-files"
}
echo "mergeable: ${SHA:0:9} on ${BASE:0:9}, logs in $L"
lane checks
lane types
if [ "$planned" = 0 ]; then
  lane vitests
  lane bridge
fi
wait
[ "$(git rev-parse HEAD)" = "$SHA" ] && [ -z "$(git status --porcelain)" ] || row 99 RED "the checkout" 0 "it changed while the checks ran: run it again"

# the gate passes on its general rules alone where the private list is missing: that is not the whole check
! grep -q 'no private list' "$L/3.log" 2>/dev/null || row 95 "not run" "private words" 0 "no scripts/personal-denylist.txt in this checkout"

# ---- the table --------------------------------------------------------------------------------------------------------------
echo
for n in $(ls "$L/rows" | sort -n); do cat "$L/rows/$n"; done >"$L/table"
awk -F '\t' '{ printf "%-8s %-58s %4d s  %s\n", $1, $2, $3, $4 }' "$L/table"
for n in $(ls "$L/rows" | sort -n); do
  grep -q '^RED' "$L/rows/$n" && [ -f "$L/$n.log" ] || continue
  printf '\n%s (%s)\n' "$(cut -f2 "$L/rows/$n")" "$L/$n.log"
  causes "$L/$n.log" | sed 's/^/  /'
done
echo
echo "commits: $commits, files: $(wc -l <"$L/files" | tr -d ' '), time: $((SECONDS - T0)) s"
echo "protected files: ${prot:-no}"
echo "Swift: ${swift:-no}"
echo "kit: $([ -n "$kit" ] && echo "yes, the lander raises its number" || echo no)"
[ -z "$numbers" ] || echo "note: it changes $numbers, which the lander sets: leave that out of a piece"
first="$(awk -F '\t' '$1 == "RED" { print $2 ": " $4; exit }' "$L/table")"
missing="$(awk -F '\t' '$1 == "not run" { printf "%s%s", s, $2; s = "; " }' "$L/table")"
if [ -n "$first" ]; then echo "NOT: $first"; exit 1; fi
if [ -n "$missing" ]; then echo "NOT ALL RUN: ${SHA:0:9} on ${BASE:0:9}, nothing red; missing: $missing"; exit 3; fi
# a pass is said only on what stands there: nothing but ok, and the four steps that always run
[ "$(grep -c '^ok' "$L/table")" = "$(wc -l <"$L/table" | tr -d ' ')" ] && for n in 1 2 3 4; do grep -q '^ok' "$L/rows/$n" || exit 1; done || { echo "NOT: the results are not complete ($L)"; exit 1; }
echo "MERGEABLE $SHA on $BASE"
