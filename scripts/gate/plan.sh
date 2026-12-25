# shellcheck shell=bash
# The gate's planning helpers (what a change runs), sourced by scripts/gate.sh, which owns CHANGED, VITEST_ROOTS, the plan's lists
# and the other globals these read at call time. Definitions only: nothing here runs when it is sourced.
uniq_into() { # uniq_into <array name> <path...>: the paths, sorted, without repeats
  local name="$1"
  shift
  local -a out=()
  [ $# -gt 0 ] && while IFS= read -r -d '' x; do out+=("$x"); done < <(printf '%s\0' "$@" | LC_ALL=C sort -zu)
  eval "$name=(\"\${out[@]+\"\${out[@]}\"}\")"
}
# lines_of <text>: _LO_LINES=(the text's non-empty lines). The per-file loop in plan_suites reads a command's output this way,
# never `done < <(cmd)`: bash 3.2 (the macOS /bin/bash) keeps each of those descriptors open until the whole planning step
# ends, and at descriptor 256 writes one byte past its own table (subst.c add_fifo_list, fixed in bash 5), so a change of
# about 80 files or more could abort the gate, or empty the lists it planned from (2026-11-13; gate-large-change.test.ts).
# No pipe, no temp file: nothing to leak or fail.
lines_of() {
  local IFS=$'\n' noglob=0
  case $- in *f*) noglob=1 ;; esac
  set -f
  # shellcheck disable=SC2206 # split on newlines only, with globbing off (not LINES: bash 5 resets that one to the terminal height)
  _LO_LINES=($1)
  [ "$noglob" = 1 ] || set +f
}
# scan_readers <file>...: which tests read each file, for all of them in one pass over the tests (scripts/gate/readers.pl, which says
# every rule). Argument i (from 0) gets R_NAMES[i] (the tests of READERS_POOL that name it), R_VIT[i] and R_BUN[i] (a .sh or .py
# name anywhere in a test of SCRIPT_TESTS / BRIDGE_TESTS) and R_LISTS[i] ("<test><US><folder>", US \037: a name may hold a tab;
# the tests of LISTERS that list a folder of its), each one a line per answer. A reader that fails, or whose answer is not whole,
# refuses: never a plan with fewer tests.
scan_readers() {
  local out line k i n TAB=$'\t' _LO_LINES=()
  R_NAMES=() R_VIT=() R_BUN=() R_LISTS=()
  [ $# -gt 0 ] || return 0
  out="$({
    printf 'C\037%s\0' "$@"
    printf 'P\037%s\0' "$READERS_POOL"
    printf 'L\037%s\0' "$LISTERS"
    printf 'V\037%s\0' "$SCRIPT_TESTS"
    printf 'B\037%s\0' "$BRIDGE_TESTS"
  } | perl "$GS/gate/readers.pl" "$WHOLE_FOLDERS")" || refuse "the search for the tests that read the changed files failed (above): nothing runs on a partial plan"
  lines_of "$out" # (no here-string, no process substitution: see lines_of)
  n=${#_LO_LINES[@]}
  [ "$n" -gt 0 ] && [ "${_LO_LINES[n - 1]}" = ok ] || refuse "the search for the tests that read the changed files gave no whole answer: nothing runs on a partial plan"
  unset "_LO_LINES[n - 1]"
  for line in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do
    k="${line%%"$TAB"*}" line="${line#*"$TAB"}"
    i="${line%%"$TAB"*}" line="${line#*"$TAB"}"
    case "$k" in
      N) R_NAMES[i]="${R_NAMES[i]-}$line"$'\n' ;;
      V) R_VIT[i]="${R_VIT[i]-}$line"$'\n' ;;
      B) R_BUN[i]="${R_BUN[i]-}$line"$'\n' ;;
      L) R_LISTS[i]="${R_LISTS[i]-}$line"$'\n' ;;
      *) refuse "the search for the tests that read the changed files gave a line that is not one of its own" ;;
    esac
  done
}
guards_reading() { # guards_reading <file>: prints each guard of GUARDS with a gate-reads pattern that matches it (reader_pools first)
  local f="$1" k=0 p
  set -f # a pattern is matched, never expanded against the files (this runs in a $( ) subshell, so it stays there)
  while [ "$k" -lt "$NGUARDS" ]; do
    # shellcheck disable=SC2254,SC2086 # $p unquoted on purpose: it is the pattern
    for p in ${GUARD_PATS[k]}; do case "$f" in $p) printf '%s\n' "${GUARD_FILES[k]}" && break ;; esac; done
    k=$((k + 1))
  done
}
reaches_bridge_suite() { # 0 when a change to `f` runs the whole bridge suite (the rule in plan_suites, below)
  case "$1" in
    apps/bridge/test/*.test.ts) [ -e "$1" ] && return 1 ;;
    apps/bridge/* | packages/protocol/src/* | packages/testkit/src/* | packages/protocol/fixtures/* | \
      packages/protocol/test/support/* | packages/testkit/fixtures/* | apps/desktop/Tests/* | apps/desktop/Resources/* | \
      apps/desktop/Sources/* | plugins/talos-app-mod/* | apps/chronos/* | kit/* | examples/* | docs/SETUP.md) ;;
    third_party/chronos/*) ;; # the old copy: for as long as it is in the tree, or a change deletes it
    *) return 1 ;;
  esac
  return 0
}
reader_pools() { # GUARDS, the guards over test files (with their patterns), and READERS_POOL, every test file (for scan_readers)
  local t _LO_LINES=()
  # shellcheck disable=SC2086
  GUARDS="$(grep -rlE --include='*.test.ts' --include='*.test.tsx' '^// gate-reads:' $VITEST_ROOTS apps/bridge/test 2>/dev/null)"
  # shellcheck disable=SC2086
  READERS_POOL="$(find $VITEST_ROOTS apps/bridge/test \( -name node_modules -prune \) -o \( -name '*.test.ts' -o -name '*.test.tsx' \) -type f -print 2>/dev/null)"
  # each guard's patterns, read once
  NGUARDS=0 GUARD_FILES=() GUARD_PATS=()
  lines_of "$GUARDS"
  for t in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do
    GUARD_FILES[NGUARDS]="$t"
    GUARD_PATS[NGUARDS]="$(sed -n 's#^// gate-reads:##p' "$t")" || refuse "the guard $t cannot be read: what it reads is not known"
    NGUARDS=$((NGUARDS + 1))
  done
}
plan_suites() {
  local f t d x i=-1 named US=$'\037' _LO_LINES=() vit=() bun=() vproj=() folder_tests=() kit_all=0
  # the tests that list files at all
  # shellcheck disable=SC2086
  LISTERS="$(grep -rlE --include='*.test.ts' "$LISTS_FILES" $VITEST_ROOTS apps/bridge/test 2>/dev/null)"
  reader_pools
  # where a .sh or .py name is looked for (find, like grep -r, follows no link)
  # shellcheck disable=SC2086
  SCRIPT_TESTS="$(find $VITEST_ROOTS -name '*.test.ts' -type f -print 2>/dev/null)"
  BRIDGE_TESTS="$(find apps/bridge/test -name '*.test.ts' -type f -print 2>/dev/null)"
  scan_readers "${CHANGED[@]+"${CHANGED[@]}"}"
  for f in "${CHANGED[@]+"${CHANGED[@]}"}"; do
    i=$((i + 1))
    # The bridge: its tests reach a file through other modules (which no list of importers by name finds), read
    # fixtures and JSON by path, and break on a deleted file. So anything under apps/bridge/ but a changed test file, a
    # deletion included, and the fixtures its tests read, run the whole bridge suite (a bridge change that ran a fraction
    # of the tests that exercise it, and CI was the first full run, 2026-11-12).
    reaches_bridge_suite "$f" && BUN_ALL=1
    # A deleted file in a Vitest app: `vitest related` cannot follow a file that is gone, and a test may read it by path,
    # so that app's whole project runs (the type check catches a broken import, not a test that reads the file).
    if [ ! -e "$f" ]; then
      case "$f" in apps/web/*) vproj+=(web) ;; apps/relay/*) vproj+=(relay) ;; apps/mobile/*) vproj+=(mobile) ;; esac
    fi
    # The web and protocol suites run whole for a change to either, or to a source they import: words that a test far from the
    # changed file pins went red only in the longer gate (12-24). What one guard of theirs merely reads (bridge source) plans
    # that guard alone (gate-reads, below).
    case "$f" in
      apps/web/* | packages/protocol/* | packages/testkit/src/* | packages/testkit/fixtures/* | packages/integrations/src/* | \
        apps/relay/src/* | apps/relay/test/core/* | examples/*) vproj+=(web protocol) ;;
    esac
    # words and assets (anything the suites below do not plan), and the two code files a test opens by name: the tests that name
    # it, a deleted or renamed one too. A changed test file is named by a doc test that cites its titles (bc69061a renamed relay
    # tests and no gate ran the doc test); install.sh by the tests that run it (a deleted one is no .sh the loop below finds).
    # Not any other source file: a source is read by a guard that says so (`// gate-reads:`, below), and a file like
    # memory/cli.ts is named by 66 tests.
    case "$f" in
      *.test.ts | *.test.tsx | *.spec.ts | install.sh) named=1 ;;
      *.ts | *.tsx | *.mts | *.js | *.mjs | *.json | *.sh | *.py) named=0 ;;
      *) named=1 ;;
    esac
    if [ "$named" = 1 ]; then
      lines_of "${R_NAMES[i]-}"
      for t in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do
        folder_tests+=("$t")
        FOLDER_HITS+=("$t <- $f (names it)")
      done
    fi
    # a file the installer or the kit is made of (kit-source in test-groups.txt), a deleted one too: every kit test
    if [ "$GROUPS_OK" = 1 ] && [ "$kit_all" = 0 ] && tg_in kit-source "$f"; then
      kit_all=1
      lines_of "$(tg_files kit)"
      folder_tests+=("${_LO_LINES[@]+"${_LO_LINES[@]}"}")
      FOLDER_HITS+=("the installer and kit tests <- $f (test-groups.txt)")
    fi
    # the guards that read this file by its folder or name, not by import; for a deletion too (a guard may name a file that
    # must exist)
    lines_of "$(guards_reading "$f")"
    for t in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do
      folder_tests+=("$t")
      FOLDER_HITS+=("$t <- $f (reads it)")
    done
    [ -e "$f" ] || continue # deleted: its importers are found through what else changed, or by the type check
    # tests that read a folder by listing it (kit-tests, kit-pipefail, kit-source...), not by naming the file: any kind of
    # file under kit/ counts, and every .sh or .py
    case "$f" in kit/* | *.sh | *.py)
      lines_of "${R_LISTS[i]-}"
      for x in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do
        t="${x%%"$US"*}" d="${x#*"$US"}"
        [ -n "$t" ] || continue
        folder_tests+=("$t")
        FOLDER_HITS+=("$t <- $d (lists it)")
      done
      ;;
    esac
    case "$f" in
      *.ts | *.tsx | *.mts | *.js | *.mjs | *.json | *.sh | *.py) ;;
      *) continue ;; # words and assets: their readers are planned above
    esac
    case "$f" in
      apps/bridge/test/*.test.ts) bun+=("$f") ;; # any depth: a case * takes / too
    esac
    case "$f" in
      *.sh | *.py)
        # a shell or Python script is not imported: its tests are the ones that name it (and, above, the ones that list its
        # folder), in the Vitest projects or the bridge
        lines_of "${R_VIT[i]-}"
        vit+=("${_LO_LINES[@]+"${_LO_LINES[@]}"}")
        lines_of "${R_BUN[i]-}"
        bun+=("${_LO_LINES[@]+"${_LO_LINES[@]}"}")
        ;;
      apps/bridge/*) ;; # bun's, above
      *.json) case "$f" in */package.json | */tsconfig*.json) ;; *) [ "${f%%/*}" = scripts ] && vit+=("$f") ;; esac ;;
      *)
        # a module in a Vitest project: vitest related finds the tests that import it (and runs it if it is a test)
        for r in $VITEST_ROOTS; do case "$f" in "$r"/*) vit+=("$f") ;; esac; done
        ;;
    esac
  done
  for t in "${folder_tests[@]+"${folder_tests[@]}"}"; do case "$t" in apps/bridge/*) bun+=("$t") ;; *) vit+=("$t") ;; esac; done
  uniq_into VIT "${vit[@]+"${vit[@]}"}"
  uniq_into BUN "${bun[@]+"${bun[@]}"}"
  uniq_into VPROJ "${vproj[@]+"${vproj[@]}"}"
  return 0
}
# The installer's core tests also run with a corepack pnpm first on PATH (scripts/corepack-install-tests.sh, one more step of the
# plan) whenever the plan runs the root installer's test: that is what an install.sh, kit/ or scripts/ change plans through the
# guard lines on those tests, and a change to the test itself; not --full, whose every-project run has the tests once already and
# which plans from no change. The second count (plan-check.cjs) says the same from its own list.
# The Swift packages a change must build (the gate's "swift build" step). A changed *.swift file, or a Package.resolved, belongs to
# the nearest folder above it that holds a Package.swift (a changed Package.swift is a *.swift file). apps/mobile/ios/App is the Xcode
# app (its CapApp-SPM package is generated and pulls Capacitor): too slow for a gate, CI's mobile job builds it. A deleted file counts
# by its folder, so a deleted source still builds what is left.
swift_package_of() { # prints the package folder of changed file `f`, or nothing
  local f="$1" d
  case "$f" in *.swift | */Package.resolved) ;; *) return 0 ;; esac
  d="${f%/*}"
  [ "$d" != "$f" ] || return 0
  while [ -n "$d" ]; do
    case "$d" in apps/mobile/ios/App | apps/mobile/ios/App/*) return 0 ;; esac
    if [ -f "$d/Package.swift" ]; then
      printf '%s\n' "$d"
      return 0
    fi
    case "$d" in */*) d="${d%/*}" ;; *) return 0 ;; esac
  done
}
# The Mac app's Core tests also read files that are not Swift (protocol fixtures, kit files, ...): a changed path on
# scripts/ci-desktop-gate.sh's list plans apps/desktop too. A copy of the gate alone (its own tests) has no list.
desktop_listed() { # prints apps/desktop when a changed path is on the desktop list
  local hit
  [ -f "$GS/ci-desktop-gate.sh" ] && [ -f apps/desktop/Package.swift ] && [ "${#CHANGED[@]}" -gt 0 ] || return 0
  hit="$(printf '%s\n' "${CHANGED[@]}" | bash "$GS/ci-desktop-gate.sh" --match)" || return 1
  [ -z "$hit" ] || echo apps/desktop
}
plan_swift() { # SWIFT = the package folders to build for CHANGED, sorted, once each; SWIFT_PARSE = the Xcode app's changed *.swift files
  local f p all=() parse=()
  p="$(desktop_listed)" || refuse "scripts/ci-desktop-gate.sh --match failed: whether this change needs the Mac app's tests is not known"
  [ -z "$p" ] || all+=("$p")
  for f in "${CHANGED[@]+"${CHANGED[@]}"}"; do
    p="$(swift_package_of "$f")"
    [ -z "$p" ] || all+=("$p")
    case "$f" in apps/mobile/ios/App/*.swift) [ ! -f "$f" ] || parse+=("$f") ;; esac # a deleted file has nothing to parse
  done
  uniq_into SWIFT "${all[@]+"${all[@]}"}"
  uniq_into SWIFT_PARSE "${parse[@]+"${parse[@]}"}"
}
plan_swift_all() { # --full: SWIFT = every SwiftPM package (every Package.swift but the Xcode app's), SWIFT_PARSE = the Xcode app's *.swift files
  local f d all=() parse=()
  while IFS= read -r -d '' f; do
    [ -f "$f" ] || continue # tracked, deleted in the tree
    case "$f" in apps/mobile/ios/App/*.swift) parse+=("$f") ;; esac
    case "$f" in */Package.swift) ;; *) continue ;; esac
    d="${f%/*}"
    case "$d" in apps/mobile/ios/App | apps/mobile/ios/App/*) continue ;; esac
    all+=("$d")
  done < <(git ls-files -z --cached --others --exclude-standard -- ':(glob)**/*.swift')
  uniq_into SWIFT "${all[@]+"${all[@]}"}"
  uniq_into SWIFT_PARSE "${parse[@]+"${parse[@]}"}"
}
# A change of more than PLAN_MAX files: the suites of the areas it touches, not every suite (the one full run is the release run's).
# An app's files run that app's whole Vitest project (and the bridge suite, by reaches_bridge_suite's rule); packages/ and the root's
# config and lockfile run every project but our own tools' and kit tests, and the bridge suite. kit/ and Chronos run every kit test
# (kit-source). The scripts project's tests of no group and the app tests that say what they read (gate-reads) always run: they are who
# reads docs/ and the desktop app's sources. Every other file (scripts/, .github/, install.sh, a path nobody listed) is searched as in a
# small change, and counted twice like one. Returns 1 when even the rest is too many.
AREA_ROOT='package.json|pnpm-lock.yaml|pnpm-workspace.yaml|tsconfig*.json|vitest.*|.npmrc|patches/*'
in_area() { # is `f` one that its area's whole suite answers for (plan-check.cjs has the same rule)
  local IFS='|' p
  case "$1" in apps/web/* | apps/relay/* | apps/mobile/* | apps/bridge/* | packages/*) return 0 ;; esac
  case "$1" in kit/* | apps/chronos/* | apps/desktop/* | docs/*) return 0 ;; esac
  set -f
  # shellcheck disable=SC2254,SC2086
  for p in $AREA_ROOT; do case "$1" in $p) set +f; return 0 ;; esac; done
  set +f
  return 1
}
plan_areas() {
  local f r all=0 bun_all=0 kit=0 reach=0 rest=() whole=() areas=(scripts) guards=()
  whole=("${CHANGED[@]}")
  for f in "${whole[@]}"; do
    in_area "$f" || { rest+=("$f"); continue; }
    ! reaches_bridge_suite "$f" || bun_all=1
    case "$f" in
      apps/web/*) areas+=(web) ;;
      apps/relay/*) areas+=(relay) ;;
      apps/mobile/*) areas+=(mobile) ;;
      apps/bridge/*) bun_all=1 reach=1 ;; # a changed bridge test too: the whole suite, not a list
      kit/* | apps/chronos/*)
        ! tg_in kit-source "$f" || kit=1
        case "$f" in apps/chronos/*) bun_all=1 ;; esac # the bridge's schedule tests run it
        ;;
      apps/desktop/*) reach=1 ;;
      docs/*) ;;
      *) all=1 bun_all=1 ;;
    esac
  done
  [ "${#rest[@]}" -le "$PLAN_MAX" ] || return 1
  CHANGED=("${rest[@]+"${rest[@]}"}")
  plan_suites || refuse "planning the suites failed (exit $?): nothing runs on a plan that did not finish"
  plan_corepack
  plan_check 0 areas
  CHANGED=("${whole[@]}")
  if [ "$kit" = 1 ]; then
    lines_of "$(tg_files kit)"
    VIT+=("${_LO_LINES[@]+"${_LO_LINES[@]}"}")
    plan_corepack
  fi
  # the two kit tests that read the bridge's and the desktop app's sources
  [ "$reach" = 0 ] || VIT+=(scripts/launchctl-reach-scan.test.ts scripts/uninstall-purge-app.test.ts)
  if [ "$all" = 1 ]; then for r in $VITEST_ROOTS; do areas+=("${r##*/}"); done; fi
  lines_of "$GUARDS"
  for f in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do case "$f" in scripts/* | apps/bridge/*) ;; *) guards+=("$f") ;; esac; done
  VIT+=("${guards[@]+"${guards[@]}"}")
  uniq_into "VIT" "${VIT[@]+"${VIT[@]}"}"
  uniq_into VPROJ "${VPROJ[@]+"${VPROJ[@]}"}" "${areas[@]}"
  [ "$bun_all" = 0 ] || BUN_ALL=1
}
# --direct: of the plan, the test files alone, and with them the test files that name a changed file in a quoted relative path (an
# import, a mock, a path they spawn; with or without its extension).
direct_cut() {
  local f out own kit _LO_LINES=() vit=() bun=("${BUN[@]+"${BUN[@]}"}")
  # picked for a file of their own, not as one of all the installer and kit tests (kit-source, in plan_suites)
  own="$(printf '%s\n' "${CHANGED[@]+"${CHANGED[@]}"}" "${FOLDER_HITS[@]+"${FOLDER_HITS[@]%% <- *}"}" "${R_VIT[@]+"${R_VIT[@]}"}")"
  kit="$([ "$GROUPS_OK" = 0 ] || tg_files kit)"
  for f in "${VIT[@]+"${VIT[@]}"}"; do
    case "$f" in *.test.ts | *.test.tsx) ;; *) continue ;; esac
    ! grep -Fxq -- "$f" <<<"$kit" || grep -Fxq -- "$f" <<<"$own" || continue
    vit+=("$f")
  done
  out="$({ printf '%s\0' "${CHANGED[@]+"${CHANGED[@]}"}"; printf '\0'; printf '%s' "$READERS_POOL"; } | node -e '
const [changed, pool] = require("fs").readFileSync(0, "utf8").split("\0\0"), path = require("path").posix
const bare = (f) => f.replace(/\.(d\.)?[cm]?[jt]sx?$/, "").replace(/\/index$/, "")
const want = new Set(changed.split("\0").filter((f) => f && !/\.test\.tsx?$/.test(f)).map(bare))
for (const t of pool.split("\n").filter(Boolean)) {
  const text = require("fs").readFileSync(t, "utf8")
  for (const [, rel] of text.matchAll(/["\x27`](\.\.?\/[^"\x27`\s]*)["\x27`]/g))
    if (want.has(bare(path.join(path.dirname(t), rel)))) { console.log(t); break }
}
console.log("ok")')" || refuse "the search for the tests that import the changed files failed (above): nothing runs on a partial plan"
  [ "${out##*$'\n'}" = ok ] || refuse "the search for the tests that import the changed files gave no whole answer"
  lines_of "${out%ok}"
  for f in "${_LO_LINES[@]+"${_LO_LINES[@]}"}"; do case "$f" in apps/bridge/*) bun+=("$f") ;; *) vit+=("$f") ;; esac; done
  uniq_into VIT "${vit[@]+"${vit[@]}"}"
  uniq_into BUN "${bun[@]+"${bun[@]}"}"
  local whole=() # the one exception to "no whole suite": web and protocol, when the change reaches them (plan_suites)
  for f in "${VPROJ[@]+"${VPROJ[@]}"}"; do case "$f" in web | protocol) whole+=("$f") ;; esac; done
  VPROJ=("${whole[@]+"${whole[@]}"}")
  BUN_ALL=0 COREPACK=0 FAST=1 # FAST: from here on it runs as the fast gate does (this change's lines scanned, no heavy lock)
  say "direct gate: ${#VIT[@]} Vitest and ${#BUN[@]} bridge test files belong to this change${VPROJ[*]+, and the whole ${VPROJ[*]} suites}; every suite runs overnight"
}
plan_corepack() {
  local t
  COREPACK=0
  for t in "${VIT[@]+"${VIT[@]}"}"; do [ "$t" != scripts/root-install.test.ts ] || COREPACK=1; done
}
plan_nyx() { # NYX = 1 when CHANGED holds a non-doc file under apps/nyx (its own npm package, outside `pnpm typecheck`); outside the second count
  local f
  NYX=0
  for f in "${CHANGED[@]+"${CHANGED[@]}"}"; do
    case "$f" in apps/nyx/*.md) ;; apps/nyx/*) NYX=1 ;; esac
  done
}
plan_records() { # the plan as NUL-separated NAME<US>value records, for the second count
  local v
  for v in "${VIT[@]+"${VIT[@]}"}"; do printf 'VIT\037%s\0' "$v"; done
  for v in "${BUN[@]+"${BUN[@]}"}"; do printf 'BUN\037%s\0' "$v"; done
  for v in "${VPROJ[@]+"${VPROJ[@]}"}"; do printf 'VPROJ\037%s\0' "$v"; done
  printf 'BUN_ALL\037%s\0FAST\037%s\0COREPACK\037%s\0' "$BUN_ALL" "$FAST" "$COREPACK"
}
plan_check() { # plan_check <whether --fast was asked> [areas]: areas, only the files outside an area were planned (plan_areas)
  local out groups=""
  [ "$GROUPS_OK" = 0 ] || groups="$TG_FILE"
  command -v node >/dev/null 2>&1 || refuse "no node on PATH: the plan cannot be checked, so nothing runs"
  out="$(plan_records | PLAN_AREAS="${2:-}" PLAN_GROUPS="$groups" node -e "$FAST_CHECK_JS$PLAN_CHECK_JS" -- "$BASE" "$1")"
  [ "$out" = "plan-check: ok" ] ||
    refuse "the planned suites differ from a second count of this change (above): the gate does not trust its own plan"
}
