#!/usr/bin/env bash
# The Mac release cut, as one script that refuses in one plain line (replaces the hand-run chain and the copied, edited
# publish scripts: nothing is ever swapped in). Run it from the clean release checkout, as the owner, after sourcing the secrets file
# (this script never reads that folder).
#   scripts/release-cut.sh prepare <version> <notes-file> optional: the snapshot, build and Apple's checks early, for a commit not on main yet
#   scripts/release-cut.sh cut <version> <notes-file>     steps 1-4: preflight, release run, public snapshot, build and release candidate
#   scripts/release-cut.sh promote <version>              step 5: the candidate becomes the release (after the verify)
# <notes-file> is the public commit message (git commit -F); step 1 checks it and keeps a copy, and that copy is what is committed. It
# and the release page are checked with the private personal-data list too (scripts/private-list.sh), so without that list nothing starts.
# The sha is HEAD of this checkout: there is no sha argument, so it cannot drift.
# Every refusal prints one line, "release-cut: step N: <why>", and exits 1 (64: bad arguments). Step 0 is "the inputs are there".
#  0. every secret NAME is set and its key file exists, gh is signed in as the owner, the checkout is clean at package.json's version,
#     and Finder may draw the disk image's window (make-dmg.sh --check; not asked once the candidate is published);
#     nothing else is touched before this passes.
#  1. preflight: the sha is on origin/main and nothing reviewed on origin/handoff/* is left unlanded (scripts/leftover-check.sh); the
#     work folder is empty, the tag is not already on the public repo (unless it is the one this script made for this sha), the kit
#     differs from the parent release's only under a new kit/VERSION (scripts/kit-version-check.py --base-tree), no token shape
#     (scripts/check-token-shapes.sh), the kit-bump test passes with CI_RELEASE=1 (a release run sets it; a landing gate does not),
#     the notes pass the personal-data check. Public main and the feed's version are read now and kept.
#  2. the release run: no nightly run is queued or running; dispatch ci-runner.yml with release=true for the sha and find that run (event
#     workflow_dispatch, branch main, title "CI runner release", created after the dispatch); cancel the sha's push run; wait for the
#     release run to complete; then every required local-ci/<job> on the sha (the list is `ci-local.sh --print-jobs --full <sha>`, so
#     the runner and this script share it) must be success and say "passed on " (check: "(release)" too). Any "skipped" refuses. Any
#     other local-ci/* context must pass too, unless its newest status is a cancelled run's error ("not tested: run cancelled before
#     this job reported", as the push run the release run cancels leaves it), which is ignored. A release run is
#     never dispatched twice for one sha (ci-local.sh does not rerun a sha whose first run failed): quarantine, new sha.
#     The desktop job of a release is a full run (it runs the integration tests), so its green status is the integration record.
#  3. prepare the snapshot and sign and notarize its apps alongside step 2. Only after both pass, push the tag.
#  4. release-sign-manifest.sh, release-publish.sh --rc (a prerelease that is not the latest, with
#     latest.json and its .sig on it: the feed stays on the old version until promote), the relay image check; then the feed and public
#     main are unmoved, the downloaded zip and both images match the builds, Gatekeeper accepts them, and the
#     unpacked app starts and passes its own --selftest. That writes the verify marker.
#  5. promote: only with the verify marker for this sha: the release is made the latest and its title loses "(release candidate)", the relay :stable digest equals :<version>, and
#     public main is fast-forwarded to the tag commit (no force; a non-fast-forward refuses).
# prepare: for a commit that is ready to land (reviewed and scanned: its build scripts run with the signing identity). It does step 1's
# checks that need no landing, the snapshot, the build, the signing and Apple's checks, into this version's own folders, and publishes
# nothing: no tag, no update signature (TALOS_RELEASE_KEY is not used), no CI run. The marker step-0.prepared says so. The cut takes that
# build only for the same sha, notes, signing identity, author, public releases, export rules and private list, else it throws it away
# and builds as ever; every check of the cut (on main, CI green, unchanged rules) still runs. A new sha: run prepare again, or just the cut. Still building when the
# commit lands: stop it with Ctrl-C and run the cut, which goes on where it stopped.
# Resume: run the same command again. Markers are <state>/release-<version>/step-N.done, each starting with the sha. The state folder is
# private (mode 0700, owned by you; default <work base>/state, or $RELEASE_CUT_STATE with the same rules): a marker is believed, so it is
# never kept in a synced folder, and a symlinked marker refuses. A step with a marker for this sha is skipped; a marker for another sha
# refuses. Step 2 always re-reads the statuses, and once it has dispatched (step-2.run) it never dispatches again. A failed step writes
# no marker. Nothing is created on disk until the notes, the secrets and gh are checked.
# Names only (nothing is read from a file or printed): TALOS_RELEASE_SIGN_ID, ASC_KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID, TALOS_RELEASE_KEY.
# Optional: RELEASE_SUMMARY_FILE, PUBLISH_AUTHOR, PUBLISH_PRIVATE_LIST, PUBLISH_CI_REPO,
# RELEASE_CUT_SINCE (YYYY-MM-DD, the leftover check's start),
# RELEASE_CUT_DEFER (a file, one whole handoff branch name per line, e.g. handoff/hestia/h-2092; blank lines and # lines are ignored: a
# listed branch's unlanded commits are not leftovers and each branch is printed once as "release-cut: deferred: <branch> (<n> commits)"; a
# missing or unreadable file, or a name that is no origin/handoff/* branch refuses; names are exact, never patterns),
# RELEASE_CUT_CARRY (a file of jobs that count from an older sha after a red run, with the reason; scripts/release-carry.sh: only the
# other jobs are dispatched, and each carried one is printed and kept in the step 2 marker),
# RELEASE_CUT_WORK_BASE (the private work folder, default ~/.cache/talos-release, mode 0700), RELEASE_CUT_PUBLIC_REPO / RELEASE_CUT_PUBLIC_URL, RELEASE_CUT_POLL_S,
# RELEASE_CUT_WAIT_MAX_S, RELEASE_CUT_FIND_TRIES, RELEASE_CUT_RELAY_WAIT_S.
set -uo pipefail
export GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1
REL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CALLER_PWD="$PWD"
STEP=0
refuse() { echo "release-cut: step $STEP: $1" >&2; exit 1; }
usage() { echo "release-cut: usage: release-cut.sh prepare|cut <version> <notes-file> | promote <version>" >&2; exit 64; }
say() { echo "release-cut: step $STEP: $1"; }
CMD="${1:-}" VER="${2:-}"
case "$CMD" in prepare|cut) [ $# -eq 3 ] || usage ;; promote) [ $# -eq 2 ] || usage ;; *) usage ;; esac
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
NOTES="${3:-}"
case "$NOTES" in "" | /*) ;; *) NOTES="$CALLER_PWD/$NOTES" ;; esac
cd "$REL" || { echo "release-cut: cannot enter $REL" >&2; exit 1; }
TAG="mac-v$VER"
PUBREPO="${RELEASE_CUT_PUBLIC_REPO:-treynortetik-creator/talos}"
PUBURL="${RELEASE_CUT_PUBLIC_URL:-https://github.com/$PUBREPO.git}"
OWNER_LOGIN="treynortetik-creator"
WORK_BASE="${RELEASE_CUT_WORK_BASE:-$HOME/.cache/talos-release}"
WORK="$WORK_BASE/talos-pub-$VER" OUT="$WORK_BASE/talos-rel-out-$VER"
# the resume markers decide what is skipped and what promote may ship, so they live in a private folder too (never in a folder that is
# synced to other machines: a marker made there would be trusted). Copying them out for a reader is fine; they are never read back.
STATE_BASE="${RELEASE_CUT_STATE:-$WORK_BASE/state}"
SD="$STATE_BASE/release-$VER"
POLL="${RELEASE_CUT_POLL_S:-20}"
FEED="https://github.com/$PUBREPO/releases/latest/download/latest.json"
SCR="$(mktemp -d "${TMPDIR:-/tmp}/release-cut.XXXXXX")" || { echo "release-cut: could not make a temp folder" >&2; exit 1; }
trap 'rm -rf "$SCR"' EXIT

g() { git -C "$REL" "$@"; }
# a marker: <SD>/step-<n>.done, first line the sha, then key=value lines
mfile() { echo "$SD/step-$1.done"; }
mhas() { [ -f "$(mfile "$1")" ] && [ "$(head -1 "$(mfile "$1")")" = "$SHA" ]; }
mval() { sed -n "s/^$2=//p" "$(mfile "$1")" | head -1; }
mwrite() { # <name> [key=value ...]: name is a step number or e.g. 2.run
  local f="$SD/step-$1.done"; [ "$1" = "${1%.*}" ] || f="$SD/step-$1"
  local tmp="$SD/.step-$1.tmp"; shift
  [ ! -L "$f" ] && [ ! -L "$tmp" ] && [ -d "$SD" ] && printf '%s\n' "$SHA" "$@" > "$tmp" && mv "$tmp" "$f" || refuse "could not write the marker $f"
}
node_json() { node -e "$1" "${@:2}"; } # node_json '<code reading d = stdin JSON>' args...: used for gh's JSON, never for secrets
feed_version() {
  curl -fsSL "$FEED" 2>/dev/null | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).version||""))}catch(e){}'
}
pub_main() { git ls-remote "$PUBURL" refs/heads/main 2>/dev/null | cut -f1; }
ci_repo() {
  local r="${PUBLISH_CI_REPO:-$(g remote get-url origin 2>/dev/null | sed -nE 's#^(https://github\.com/|git@github\.com:)([^/]+/[^/]+)$#\2#p' | sed 's/\.git$//')}"
  [[ "$r" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  echo "$r"
}
# why release-app.sh failed, in one line: its own last line, and when that says "(see the line above)", the (up to four) lines the failed
# step printed since release-app.sh last spoke. The log has already been scrubbed.
app_why() { # <log>
  local last above
  last="$(tail -1 "$1")"
  case "$last" in *" (see the line above)"*) ;; *) printf '%s' "$last"; return 0 ;; esac
  above="$(sed '$d' "$1" | awk '/^release-app: / { n = 0; next } NF { a[++n] = $0 } END { for (i = (n > 4 ? n - 3 : 1); i <= n; i++) printf "%s%s", a[i], (i < n ? " | " : "") }')"
  printf '%s%s: %s' "${last%% (see the line above)*}" "${last#* (see the line above)}" "${above:-no reason was printed}"
}

# A folder this script builds and signs in must be ours alone: not a symlink, owned by this uid (the base also mode 0700), so nobody else
# can plant a folder or a link there and have it built, signed, published or removed. Checked before every use.
uid_of() { stat -f %u "$1" 2>/dev/null || stat -c %u "$1" 2>/dev/null; }
mode_of() { stat -f %Lp "$1" 2>/dev/null || stat -c %a "$1" 2>/dev/null; }
own_dir() { # <path> [required mode]: refuses a symlink, a non-folder, another owner; an absent path is fine
  [ ! -L "$1" ] || refuse "$1 is a symlink"
  [ -e "$1" ] || return 0
  [ -d "$1" ] || refuse "$1 is not a folder"
  [ "$(uid_of "$1")" = "$(id -u)" ] || refuse "$1 is owned by uid $(uid_of "$1"), not by you"
  [ -z "${2:-}" ] || [ "$(mode_of "$1")" = "$2" ] || refuse "$1 has mode $(mode_of "$1"), not $2"
}
guard_dirs() {
  own_dir "$WORK_BASE" 700
  own_dir "$STATE_BASE" 700
  own_dir "$SD" 700
  own_dir "$WORK"
  own_dir "$OUT"
}

# ---- step 0: the inputs ----
STEP=0
g rev-parse --git-dir >/dev/null 2>&1 || refuse "$REL is not a git checkout"
SHA="$(g rev-parse HEAD)" || refuse "could not read HEAD"
[ -z "$(g status --porcelain)" ] || refuse "the checkout is not clean"
HAVE="$(node -p 'require(process.argv[1]).version' "$REL/package.json" 2>/dev/null)"
[ "$HAVE" = "$VER" ] || refuse "package.json says version '${HAVE:-nothing}', not $VER: land the version commit first"
[ -z "${RELEASE_CUT_PASS_NUMBER:-}" ] || [[ "$RELEASE_CUT_PASS_NUMBER" =~ ^[0-9a-f]{64}$ ]] || refuse "RELEASE_CUT_PASS_NUMBER is not 64 hex characters"
case "$WORK_BASE" in /?*) ;; *) refuse "RELEASE_CUT_WORK_BASE '$WORK_BASE' is not an absolute folder" ;; esac
guard_dirs
# made by prepare, and no cut has taken it yet: the only markers that may be of another sha, and be thrown away
EARLY="$SD/step-0.prepared"
early() { [ -f "$EARLY" ] && [ ! -L "$EARLY" ] && [ ! -e "$SD/step-1.done" ] && [ ! -L "$SD/step-1.done" ]; }
check_markers() {
  for f in "$SD"/step-*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    { [ ! -L "$f" ] && [ -f "$f" ]; } || refuse "marker $(basename "$f") is a symlink or not a plain file"
    case "${f##*/step-}" in 0.prepared | 3.pending | 4.started | 4.build) ! early || continue ;; esac
    old="$(head -1 "$f")"
    [ "$old" = "$SHA" ] || refuse "marker $(basename "$f") is for ${old:0:7}, this checkout is ${SHA:0:7}"
  done
}
check_markers
CIREPO="$(ci_repo)" || refuse "could not tell which repo holds the CI statuses (PUBLISH_CI_REPO=OWNER/NAME)"
command -v gh >/dev/null || refuse "gh is needed"
if [ "$CMD" != promote ]; then
  [ -s "$NOTES" ] || refuse "the notes file '$NOTES' is missing or empty"
  KEYS="ASC_KEY_PATH TALOS_RELEASE_KEY"
  [ "$CMD" = cut ] || { KEYS=ASC_KEY_PATH; unset TALOS_RELEASE_KEY; } # nothing is signed for the updater before the cut
  for n in TALOS_RELEASE_SIGN_ID ASC_KEY_ID ASC_ISSUER_ID $KEYS; do
    [ -n "${!n:-}" ] || refuse "$n is not set: source the secrets file first"
  done
  for n in $KEYS; do [ -f "${!n}" ] || refuse "$n does not name a file that exists"; done
  # the public words (the notes, the release page) are checked with the private list too, as the snapshot is
  . "$REL/scripts/private-list.sh"
  private_list "$REL" || refuse "no private personal-data list (scripts/personal-denylist.txt here or in the main checkout, or PUBLISH_PRIVATE_LIST): run this on the machine that keeps it"
  PRIVATE_RULES=(env "CHECK_EXTRA_RULES=$PRIVATE_LIST" "CHECK_PRIVATE_DOCS=$PRIVATE_DOCS")
  [ -z "${RELEASE_SUMMARY_FILE:-}" ] || [ -f "$RELEASE_SUMMARY_FILE" ] || refuse "RELEASE_SUMMARY_FILE is not a file"
  export TALOS_RELEASE_SIGN_ID ASC_KEY_ID ASC_ISSUER_ID $KEYS
fi
LOGIN="$(gh api user --jq .login </dev/null 2>/dev/null)" || refuse "gh is not signed in"
[ "$LOGIN" = "$OWNER_LOGIN" ] || refuse "gh is signed in as ${LOGIN:-nobody}, not $OWNER_LOGIN"
if [ "$CMD" != promote ] && ! mhas 4 && [ ! -f "$SD/step-4.published" ]; then
  bash "$REL/apps/desktop/scripts/make-dmg.sh" --check </dev/null >"$SCR/finder.log" 2>&1 || refuse "this Mac cannot make the disk image: $(tail -1 "$SCR/finder.log" | sed 's/^make-dmg: //')"
fi
# only now, with every input good, are the private folders made (mode 0700), and checked again
if [ "$CMD" != promote ]; then
  (umask 077 && mkdir -p -m 700 -- "$WORK_BASE" "$STATE_BASE" "$SD") || refuse "could not create the private folders under $WORK_BASE"
  guard_dirs
  # A killed shell can leave its workers alive. Their inherited lock keeps a retry out until they stop.
  [ ! -L "$STATE_BASE/cut.lock" ] && exec 8>>"$STATE_BASE/cut.lock" || refuse "could not open the cut lock"
  perl -MFcntl=:flock -e 'open(my $f, ">&=", 8) or exit 1; flock($f, LOCK_EX|LOCK_NB) or exit 1' || refuse "another release cut is still running (or a prepare)"
  check_markers
fi

# ---- step 5: promote ----
if [ "$CMD" = promote ]; then
  STEP=5
  mhas 4 || refuse "no verify marker for ${SHA:0:7} (run: release-cut.sh cut $VER <notes> to the end first)"
  PUBSHA="$(mval 3 public)"
  [[ "$PUBSHA" =~ ^[0-9a-f]{40}$ ]] || refuse "the step 3 marker names no public commit"
  [ "$(git ls-remote "$PUBURL" "refs/tags/$TAG" | cut -f1)" = "$PUBSHA" ] || refuse "$TAG on the public repo is not the commit this script made (${PUBSHA:0:7})"
  [ -d "$WORK/public/.git" ] || refuse "$WORK/public is gone: the fast-forward needs the clone step 3 left"
  git -C "$WORK/public" fetch -q "$PUBURL" +refs/heads/main:refs/remotes/origin/main </dev/null 2>/dev/null || refuse "could not fetch public main"
  MAIN_NOW="$(git -C "$WORK/public" rev-parse refs/remotes/origin/main)"
  git -C "$WORK/public" merge-base --is-ancestor "$MAIN_NOW" "$PUBSHA" || refuse "public main (${MAIN_NOW:0:7}) is not an ancestor of $TAG (${PUBSHA:0:7}): not a fast-forward, nothing promoted"
  VIEW="$(gh release view "$TAG" --repo "$PUBREPO" --json isPrerelease </dev/null 2>/dev/null)" || refuse "no release $TAG on $PUBREPO"
  if [ "$(node_json 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).isPrerelease))' <<<"$VIEW")" = true ]; then
    gh release edit "$TAG" --repo "$PUBREPO" --prerelease=false --latest --title "Talos $VER" </dev/null >/dev/null 2>&1 || refuse "gh release edit failed on $TAG"
    say "$TAG is now the latest release"
  else say "$TAG was already a full release"; fi
  # the relay's :stable must be the same image as :<version> (the promote workflow points it there; it takes a while)
  reg="${CHECK_RELAY_IMAGE_REGISTRY:-https://ghcr.io}" img="$(printf '%s' "${PUBREPO%%/*}" | tr '[:upper:]' '[:lower:]')/talos-relay"
  digest() {
    local tok
    tok="$(curl -fsS "$reg/token?scope=repository:$img:pull" 2>/dev/null | node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).token||"")}catch(e){}')"
    [ -n "$tok" ] || return 1
    curl -fsSI -L -H "Authorization: Bearer $tok" -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.manifest.v1+json" \
      "$reg/v2/$img/manifests/$1" 2>/dev/null | tr -d '\r' | awk -F': ' 'tolower($1) == "docker-content-digest" { print $2; exit }'
  }
  deadline=$((SECONDS + ${RELEASE_CUT_RELAY_WAIT_S:-900}))
  while :; do
    A="$(digest stable)" B="$(digest "$VER")"
    [ -n "$B" ] && [ "$A" = "$B" ] && break
    [ "$SECONDS" -lt "$deadline" ] || refuse "relay :stable is '${A:-unreadable}' but :$VER is '${B:-unreadable}': the release is public; run gh workflow run relay-image.yml -f version=$VER, then promote again"
    sleep "$POLL"
  done
  say "relay :stable equals :$VER"
  if [ "$MAIN_NOW" != "$PUBSHA" ]; then
    git -C "$WORK/public" push -q "$PUBURL" "$PUBSHA:refs/heads/main" </dev/null 2>/dev/null || refuse "the push of public main to ${PUBSHA:0:7} was refused (not a fast-forward?)"
  fi
  mwrite 5
  echo "release-cut: promoted $VER (${SHA:0:7}); public main is ${PUBSHA:0:7}"
  exit 0
fi

# ---- step 1: preflight ----
STEP=1
pub_tags() { # every plain release tag on the public repo and its commit, as one number
  local t
  t="$(git ls-remote --tags --refs "$PUBURL" 'refs/tags/mac-v*' 2>/dev/null)" || return 1
  { grep -E 'refs/tags/mac-v[0-9]+\.[0-9]+\.[0-9]+$' <<<"$t" || :; } | LC_ALL=C sort | shasum -a 256 | cut -d' ' -f1
}
notes_clean() { # <folder holding only that file> [what to call it]: the check prints the rule's line and the file's line, never the word
  "${PRIVATE_RULES[@]}" CHECK_ALL_FILES=1 CHECK_NO_GIT=1 bash "$REL/scripts/check-no-personal.sh" "$1" >"$SCR/personal.log" 2>&1 ||
    refuse "the ${2:-notes file} did not pass the personal-data check: $(grep -v 'check-no-personal: FAILED' "$SCR/personal.log" | head -1)"
}
early_val() { sed -n "s/^$1=//p" "$EARLY" | head -1; }
early_bad() { # why the early build cannot be used, or nothing
  local pub
  [ "$(head -1 "$EARLY")" = "$SHA" ] || { echo "it was made for $(head -1 "$EARLY" | cut -c1-7)"; return; }
  [ "$(early_val notes)" = "$NOTES_SUM" ] || { echo "the notes have changed, and they are the public commit's message"; return; }
  [ "$(early_val by)" = "$BY" ] || { echo "the signing identity or PUBLISH_AUTHOR has changed"; return; }
  [ "$(early_val tags)" = "$TAGS" ] || { echo "the public releases have changed since"; return; }
  [ -f "$SD/step-3.pending" ] || return 0
  bash "$REL/scripts/publish-public.sh" --same-rules "$SHA" "$PUBURL" "$WORK" </dev/null >"$SCR/rules.log" 2>&1
  case $? in
    0) ;;
    3) tail -1 "$SCR/rules.log" | sed 's/^publish-public: //'; return ;;
    *) refuse "could not compare the early build with today's rules, so it is kept: $(tail -1 "$SCR/rules.log")" ;;
  esac
  [ -f "$SD/step-4.build" ] || return 0
  pub="$(sed -n 's/^public=//p' "$SD/step-4.build")"
  [ -f "$OUT/Talos-$VER-universal.zip" ] && [ "$(git -C "$WORK/public" rev-parse HEAD 2>/dev/null)" = "${pub:-none}" ] || echo "its files are gone"
}
drop_early() { # its own marker goes last: a drop that was killed is done again
  guard_dirs
  rm -f -- "$SD/step-3.pending" "$SD/step-4.started" "$SD/step-4.build"
  rm -rf -- "$OUT" "$WORK"
  [ ! -e "$OUT" ] && [ ! -e "$WORK" ] || refuse "the early build is still there after removing it ($OUT, $WORK)"
  rm -f -- "$EARLY"
}
landed() { # the commit is on main and nothing reviewed is left behind
  g fetch --quiet origin +refs/heads/main:refs/remotes/origin/main </dev/null 2>/dev/null || refuse "could not fetch origin's main"
  g fetch --quiet --prune origin '+refs/heads/handoff/*:refs/remotes/origin/handoff/*' </dev/null 2>/dev/null || refuse "could not fetch origin's handoff branches (a stale list would hide unlanded work)"
  bash "$REL/scripts/leftover-check.sh" --main "$SHA" >/dev/null || refuse "${SHA:0:7} is not on origin/main (a release is cut from a commit of main)"
  DEFER=""
  if [ -n "${RELEASE_CUT_DEFER:-}" ]; then
    [ -f "$RELEASE_CUT_DEFER" ] && [ -r "$RELEASE_CUT_DEFER" ] || refuse "RELEASE_CUT_DEFER '$RELEASE_CUT_DEFER' is not a readable file"
    KNOWN="$(g for-each-ref --format='%(refname)' refs/remotes/origin/handoff)"
    while IFS= read -r dl || [ -n "$dl" ]; do
      dl="${dl#"${dl%%[![:space:]]*}"}" dl="${dl%"${dl##*[![:space:]]}"}"
      case "$dl" in '' | '#'*) continue ;; esac
      printf '%s\n' "$KNOWN" | grep -qxF -- "refs/remotes/origin/$dl" || refuse "RELEASE_CUT_DEFER lists '$dl', which is no origin/handoff/* branch"
      DEFER="$DEFER$dl"$'\n'
    done <"$RELEASE_CUT_DEFER"
  fi
  LEFT="$(bash "$REL/scripts/leftover-check.sh" "$SHA" ${RELEASE_CUT_SINCE:+"$RELEASE_CUT_SINCE"})" && LRC=0 || LRC=$?
  if [ "$LRC" -eq 1 ] && [ -n "$DEFER" ]; then
    KEEP="" SKIPPED=""
    while IFS= read -r ll; do
      [ -n "$ll" ] || continue
      lb="handoff/${ll%% | *}"
      if printf '%s' "$DEFER" | grep -qxF -- "$lb"; then SKIPPED="$SKIPPED$lb"$'\n'; else KEEP="$KEEP$ll"$'\n'; fi
    done <<<"$LEFT"
    [ -z "$SKIPPED" ] || printf '%s' "$SKIPPED" | sort | uniq -c | while read -r n b; do echo "release-cut: deferred: $b ($n commits)" >&2; done
    if [ -z "$KEEP" ]; then LRC=0; else LEFT="${KEEP%$'\n'}"; fi
  fi
  if [ "$LRC" -ne 0 ]; then
    [ -z "$LEFT" ] || printf '%s\n' "$LEFT" >&2
    refuse "reviewed commits on origin/handoff/* are not in ${SHA:0:7} (listed above): land them or drop them first"
  fi
}
if mhas 1; then
  [ "$CMD" = cut ] || refuse "a cut of $VER has begun for ${SHA:0:7}: run the cut again"
  say "done before (marker), skipped"
else
  if [ "$CMD" = cut ]; then landed; else
    g fetch --quiet origin +refs/heads/main:refs/remotes/origin/main </dev/null 2>/dev/null || refuse "could not fetch origin's main"
    g merge-base --is-ancestor refs/remotes/origin/main "$SHA" || refuse "${SHA:0:7} is not built on origin/main's tip: it cannot land as it is"
  fi
  guard_dirs
  # one copy of the notes: it is compared and checked here, kept beside the markers, and is what step 3 commits, whatever the file says by then
  mkdir -p "$SCR/notes" && cp "$NOTES" "$SCR/notes/notes.txt" && [ -s "$SCR/notes/notes.txt" ] || refuse "could not copy the notes file"
  NOTES_SUM="$(shasum -a 256 <"$SCR/notes/notes.txt" | cut -d' ' -f1)"
  BY="$(printf '%s\n' "$TALOS_RELEASE_SIGN_ID" "${PUBLISH_AUTHOR:-}" | shasum -a 256 | cut -d' ' -f1)"
  TAGS="$(pub_tags)" || refuse "could not read the public repo $PUBURL"
  if early; then
    WHY="$(early_bad)" || exit 1
    if [ -n "$WHY" ]; then say "throwing the early build away: $WHY"; drop_early
    elif [ -f "$SD/step-4.build" ]; then say "using the build made early for ${SHA:0:7}"
    else say "going on with the early build that was not finished"; fi
  fi
  if ! early && [ -e "$WORK" ] && [ -n "$(ls -A "$WORK" 2>/dev/null)" ]; then refuse "$WORK is not empty: give publish-public.sh a new folder"; fi
  git ls-remote "$PUBURL" >/dev/null 2>&1 || refuse "could not read the public repo $PUBURL"
  if [ -n "$(git ls-remote "$PUBURL" "refs/tags/$TAG" | cut -f1)" ]; then
    refuse "tag $TAG is already on the public repo and no marker says this script made it for ${SHA:0:7}"
  fi
  # the parent release: the newest plain mac-v tag below this one (the kit is compared with the tree that really shipped)
  PARENT="$(git ls-remote --tags --refs "$PUBURL" 'refs/tags/mac-v*' | sed 's#.*refs/tags/##' | grep -E '^mac-v[0-9]+\.[0-9]+\.[0-9]+$' | { cat; echo "$TAG"; } | sort -uV | awk -v t="$TAG" '$0 == t { print prev; exit } { prev = $0 }')"
  if [ -n "$PARENT" ]; then
    git clone -q --depth 1 --branch "$PARENT" "$PUBURL" "$SCR/parent" </dev/null 2>/dev/null || refuse "could not clone the parent release $PARENT"
    if [ -d "$SCR/parent/kit" ]; then
      # like with like: the parent is a public tree, so the candidate is this checkout's public export (export-public.sh's own list)
      EXPORT_SOURCE="$REL" bash "$REL/scripts/export-public.sh" "$SCR/export" >"$SCR/export.log" 2>&1 ||
        refuse "scripts/export-public.sh failed, so the kit could not be compared: $(tail -1 "$SCR/export.log")"
      env PYTHONDONTWRITEBYTECODE=1 python3 -B -I "$REL/scripts/kit-version-check.py" --base-tree "$SCR/parent" --tree "$SCR/export" >"$SCR/kit.log" 2>&1 ||
        refuse "the kit differs from $PARENT under the same kit/VERSION, or could not be checked: $(tail -1 "$SCR/kit.log")"
    else say "kit check skipped: $PARENT has no kit/"; fi
  else say "no parent release on the public repo: kit check skipped"; fi
  (cd "$REL" && bash scripts/check-token-shapes.sh) >"$SCR/tok.log" 2>&1 || refuse "a provider token shape is in the checkout: $(tail -1 "$SCR/tok.log")"
  notes_clean "$SCR/notes"
  # the release page's summary now, before any tag is out; release-publish.sh checks the whole page again in step 4 (a rerun skips step 1)
  if [ -n "${RELEASE_SUMMARY_FILE:-}" ]; then
    mkdir "$SCR/summary" && cp "$RELEASE_SUMMARY_FILE" "$SCR/summary/summary.txt" || refuse "could not copy the summary"
    notes_clean "$SCR/summary" summary
  fi
  (cd "$REL" && pnpm install --frozen-lockfile) >"$SCR/install.log" 2>&1 || refuse "pnpm install failed: $(tail -1 "$SCR/install.log")"
  (cd "$REL" && CI_RELEASE=1 pnpm exec vitest run scripts/kit-version-bump.test.ts) >"$SCR/bump.log" 2>&1 ||
    refuse "scripts/kit-version-bump.test.ts fails with CI_RELEASE=1 (as a release run sets it): $(tail -1 "$SCR/bump.log")"
  rm -f -- "$SD/.notes.tmp" && cp "$SCR/notes/notes.txt" "$SD/.notes.tmp" && mv -f "$SD/.notes.tmp" "$SD/notes.txt" || refuse "could not keep the checked notes in $SD"
  if [ "$CMD" = prepare ]; then
    early || mwrite 0.prepared "notes=$NOTES_SUM" "by=$BY" "tags=$TAGS"
  else
    PUBMAIN0="$(pub_main)"
    FEED0="$(feed_version)"
    [ -n "$FEED0" ] || refuse "could not read the feed's version ($FEED)"
    mwrite 1 "pubmain=$PUBMAIN0" "feed=$FEED0"
    say "ok: ${SHA:0:7} on main, public main ${PUBMAIN0:0:7}, feed $FEED0"
  fi
fi

# ---- the snapshot and the build: beside step 2 in a cut, alone in a prepare ----
. "$REL/scripts/release-jobs.sh"
SNAP=--prepare; [ "$CMD" = cut ] || SNAP=--prepare-unlanded
unmoved() { local dirty; [ "$(g rev-parse HEAD)" = "$SHA" ] && dirty="$(g status --porcelain)" && [ -z "$dirty" ]; }
prepare() {
  STEP=3
  PARENT="$(git ls-remote --tags --refs "$PUBURL" 'refs/tags/mac-v*' | sed 's#.*refs/tags/##' | grep -E '^mac-v[0-9]+\.[0-9]+\.[0-9]+$' | { cat; echo "$TAG"; } | sort -uV | awk -v t="$TAG" '$0 == t { print prev; exit } { prev = $0 }')"
  PUB="$(sed -n 's/^public=//p' "$SD/step-3.pending" 2>/dev/null | head -1)"
  if [ -z "$PUB" ]; then
    guard_dirs
    [ -e "$WORK" ] || mkdir -m 700 -- "$WORK" || refuse "could not create $WORK"
    guard_dirs
    # Preflight required an empty folder. A killed export has no snapshot marker.
    rm -rf -- "$WORK/public" "$WORK/export" "$WORK/rules"
    logged bash "$REL/scripts/publish-public.sh" "$SNAP" "$SHA" ${PARENT:+--parent "$PARENT"} "$PUBURL" "$WORK" </dev/null >"$SCR/pp.log" 2>&1 || refuse "publish-public.sh refused: $(tail -1 "$SCR/pp.log")"
    # checked once more, and that very copy committed: a rerun skips step 1, and the private list may have changed since
    rm -rf -- "$SCR/last" && mkdir "$SCR/last" && cp "$SD/notes.txt" "$SCR/last/notes.txt" || refuse "could not copy the checked notes"
    # refused: nothing is public yet, so step 1 runs again next time and takes the corrected notes file
    (notes_clean "$SCR/last") || { rm -rf -- "$WORK"; rm -f -- "$(mfile 1)"; exit 1; }
    git -C "$WORK/public" commit -q -F "$SCR/last/notes.txt" || refuse "could not commit the public snapshot"
    PUB="$(git -C "$WORK/public" rev-parse HEAD)"
    [[ "$PUB" =~ ^[0-9a-f]{40}$ ]] || refuse "could not read the snapshot commit"
    mwrite 3.pending "public=$PUB"
  fi
  STEP=4
  guard_dirs
  if [ ! -f "$SD/step-4.started" ]; then
    rm -rf -- "$OUT"
    [ ! -e "$OUT" ] && [ ! -L "$OUT" ] || refuse "$OUT is still there after removing it"
    mkdir -m 700 -- "$OUT" || refuse "could not create $OUT"
    mwrite 4.started "public=$PUB"
  fi
  grep -qxF "public=$PUB" "$SD/step-4.started" || refuse "this build belongs to a different snapshot"
  TALOS_PUBLIC_COMMIT="$PUB" bash "$REL/apps/desktop/scripts/release-app.sh" --out "$OUT" --snapshot "$WORK/public"; rc=$?
  # a checkout that moved meanwhile: nothing of that build may be used, by a rerun either, whether it ended well or not
  unmoved || { rm -rf -- "$OUT"; rm -f -- "$SD/step-4.started"; refuse "the checkout moved or changed during the build"; }
  [ "$rc" = 0 ] || exit 1
  mwrite 4.build "public=$PUB"
}
logged() { "$@" 2>&1 | release_log; }
build_failed() {
  why="$(app_why "$SD/build.log")"
  case "$why" in "release-cut: step "*) echo "$why" >&2; exit 1 ;; esac
  STEP=4
  refuse "release-app.sh failed: ${why:-the build stopped}"
}
for log in "$SD/ci.log" "$SD/build.log"; do [ ! -L "$log" ] || refuse "$log is a symlink"; done
if [ "$CMD" = prepare ]; then
  if [ ! -f "$SD/step-4.build" ]; then
    job_start "$SD/build.log" logged prepare
    release_wait || build_failed
  fi
  echo "release-cut: $VER is built and accepted by Apple for ${SHA:0:7}, and nothing is published. Once it is on main: scripts/release-cut.sh cut $VER <notes-file>"
  exit 0
fi

PUBMAIN0="$(mval 1 pubmain)" FEED0="$(mval 1 feed)"

# ---- step 2: the release run ----
STEP=2
RUNS_FIELDS=databaseId,status,conclusion,displayTitle,url,event,headBranch,headSha,createdAt
runs() { gh run list --repo "$CIREPO" --workflow ci-runner.yml --limit 100 --json "$RUNS_FIELDS" </dev/null 2>/dev/null; }
# pick <js predicate over r, t0, sha>: the matching runs, one "id status conclusion createdAt" line each
pick() { node_json 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); const [t0, sha, pred] = process.argv.slice(1)
  const f = new Function("r", "t0", "sha", "return " + pred)
  process.stdout.write(d.filter((r) => f(r, t0, sha)).map((r) => [r.databaseId, r.status, r.conclusion || "-", r.createdAt].join(" ")).join("\n"))' "${2:-}" "$SHA" "$1"; }
ACTIVE='["queued","in_progress","waiting","pending"].includes(r.status)'
RELRUN='r.event === "workflow_dispatch" && r.headBranch === "main" && r.displayTitle === "CI runner release"'
statuses() { gh api --paginate "repos/$CIREPO/commits/$SHA/statuses?per_page=100" --jq '.[] | [.context, .state, .description, .created_at, .creator.login, .target_url] | @tsv' </dev/null 2>/dev/null; }
REQ="$(cd "$REL" && bash scripts/ci-local.sh --print-jobs --full "$SHA" 2>/dev/null)" || refuse "ci-local.sh --print-jobs failed: no required job list"
[ -n "$REQ" ] || refuse "ci-local.sh --print-jobs printed no jobs"
# nyx follows the tree, not this shell's environment: a tree with apps/nyx needs local-ci/nyx, whoever runs the cut
if g rev-parse -q --verify "$SHA:apps/nyx" >/dev/null 2>&1; then
  case " $(echo $REQ) " in *" nyx "*) ;; *) REQ="$REQ"$'\n'nyx ;; esac
fi
# the jobs that count from an older sha (RELEASE_CUT_CARRY, scripts/release-carry.sh): checked before anything is dispatched
. "$REL/scripts/release-carry.sh"
T0="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[ ! -f "$SD/step-2.run" ] || T0="$(sed -n 's/^dispatched=//p' "$SD/step-2.run")"
export RELEASE_CARRY_AT="$T0" # publish-public.sh and release-publish.sh measure a carried pass against the same moment
CARRY="$(carry_jobs "$REL" "$SHA" "$CIREPO" $REQ 2>"$SCR/carry.err")" || refuse "$(tail -1 "$SCR/carry.err")"
CARRIED="$(cut -d' ' -f1 <<<"$CARRY")" RUNJOBS=""
for job in $REQ; do case " $(echo $CARRIED) " in *" $job "*) ;; *) RUNJOBS="${RUNJOBS:+$RUNJOBS,}$job" ;; esac; done
while read -r job old run why; do [ -z "$job" ] || say "CARRIED OVER: local-ci/$job from ${old:0:7}, run $run: $why"; done <<<"$CARRY"
RUNID=""
if [ -f "$SD/step-2.run" ]; then
  # a dispatch was made for this sha before (written the moment gh accepted it): never dispatch again, only look for the run
  RUNID="$(sed -n 's/^run=//p' "$SD/step-2.run")"
  [[ "$T0" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || refuse "the marker step-2.run holds no dispatch time"
  say "the release run was dispatched before ($T0): not dispatching again"
else
  ALL="$(runs)" || refuse "could not list the CI runs"
  [ -z "$(pick "/^CI runner nightly/.test(r.displayTitle) && $ACTIVE" <<<"$ALL")" ] || refuse "a nightly run is queued or running: it would take the desktop lane from the release run; wait for it"
  [ -z "$(pick "$RELRUN && $ACTIVE" <<<"$ALL")" ] || refuse "another release run is queued or running; wait for it"
  gh workflow run ci-runner.yml --repo "$CIREPO" --ref main -f "ref=$SHA" -f run_anyway=true -f release=true ${RELEASE_CUT_PASS_NUMBER:+-f "full_pass=$RELEASE_CUT_PASS_NUMBER"} ${CARRIED:+-f "jobs=$RUNJOBS"} </dev/null >/dev/null 2>&1 || refuse "could not dispatch the release run"
  mwrite 2.run "dispatched=$T0" # at once: a refusal below must never lead to a second dispatch of this sha
  say "dispatched the release run for ${SHA:0:7}"
fi
if [ -z "$RUNID" ]; then
  # created at or after the dispatch, with a minute of margin for the two clocks
  FROM="$(node -p 'new Date(Date.parse(process.argv[1]) - 60000).toISOString().slice(0, 19) + "Z"' "$T0")"
  tries="${RELEASE_CUT_FIND_TRIES:-30}"
  while :; do
    FOUND="$(pick "$RELRUN && r.createdAt >= t0" "$FROM" <<<"$(runs)")"
    [ -z "$FOUND" ] || break
    tries=$((tries - 1))
    [ "$tries" -gt 0 ] || refuse "the dispatched release run did not show up in the run list (dispatched $T0): look at the Actions page, then rerun (it will not dispatch again)"
    sleep "$POLL"
  done
  [ "$(printf '%s\n' "$FOUND" | wc -l | tr -d ' ')" = 1 ] || refuse "more than one release run was created since the dispatch: cannot tell which is ours"
  RUNID="${FOUND%% *}"
  mwrite 2.run "dispatched=$T0" "run=$RUNID"
fi
. "$REL/scripts/ci-runner/green.sh"
ci_pass() {
  local repo="$CIREPO" # ci_green_run_id (ci-runner/green.sh) reads it from its caller
# the push run of the sha would post "skipped" over the release run's statuses: cancel it whenever it is found, and never read
# statuses while it is still active
deadline=$((SECONDS + ${RELEASE_CUT_WAIT_MAX_S:-28800}))
while :; do
  ALL="$(runs)" || refuse "could not list the CI runs"
  for id in $(pick "r.event === \"push\" && r.headSha === sha && $ACTIVE" <<<"$ALL" | cut -d' ' -f1); do
    gh run cancel "$id" --repo "$CIREPO" </dev/null >/dev/null 2>&1 || refuse "could not cancel the push run $id of ${SHA:0:7}"
    say "cancelled the push run $id of ${SHA:0:7}"
  done
  ME="$(pick "$RELRUN && r.databaseId === Number(t0)" "$RUNID" <<<"$ALL")"
  [ -n "$ME" ] || refuse "the release run $RUNID is not in the run list any more"
  PUSHING="$(pick "r.event === \"push\" && r.headSha === sha && $ACTIVE" <<<"$ALL")"
  case " $ME " in *" completed "*) [ -n "$PUSHING" ] || break ;; esac
  [ "$SECONDS" -lt "$deadline" ] || refuse "the release run $RUNID has not completed in time: rerun to keep waiting"
  sleep "$POLL"
done
read -r _ _ CONC RUNSTART <<<"$ME"
[ -f "$SD/step-4.build" ] || : >"$SCR/recheck"
if [ "$CONC" != success ]; then
  : >"$SCR/ci-red"
  refuse "the release run $RUNID ended $CONC. A sha is never rerun (ci-local.sh will not): quarantine the flake, new sha"
fi
ROWS="$(statuses)" || refuse "could not read the CI statuses of ${SHA:0:7}"
: >"$SCR/ci-red"
for job in $(tr ',' ' ' <<<"$RUNJOBS"); do
  row="$(awk -F'\t' -v c="local-ci/$job" '$1 == c { print; exit }' <<<"$ROWS")"
  [ -n "$row" ] || refuse "local-ci/$job has no status on ${SHA:0:7} (required: $(echo $REQ | tr ' ' ,)). Quarantine the flake, new sha"
  IFS=$'\t' read -r _ state desc at creator url <<<"$row"
  case "$desc" in *[Ss]kipped*) refuse "local-ci/$job on ${SHA:0:7} says \"$desc\": a release skips nothing (#2068). Quarantine the flake, new sha" ;; esac
  [ "$state" = success ] || refuse "local-ci/$job on ${SHA:0:7} is $state, not success. Quarantine the flake, new sha"
  case "$desc" in "passed on "*) ;; *) refuse "local-ci/$job on ${SHA:0:7} says \"$desc\", not \"passed on ...\"" ;; esac
  if [ "$job" = check ]; then case "$desc" in *" (release)"*) ;; *) refuse "local-ci/check on ${SHA:0:7} has no \"(release)\" mark: it is not the release run's" ;; esac; fi
  # the newest status must be the release run's own, not an older pass (a push run's) with nothing newer
  [[ "$at" > "$RUNSTART" || "$at" == "$RUNSTART" ]] || refuse "local-ci/$job on ${SHA:0:7} was last posted $at, before the release run started ($RUNSTART): it is not that run's answer"
  # A dispatch's headSha is the tip of main, even for an older ref. Tie the exact commit's statuses to this run.
  [ "$creator" = 'github-actions[bot]' ] && [ "$(ci_green_run_id "$url")" = "$RUNID" ] ||
    refuse "local-ci/$job on ${SHA:0:7} is not from release run $RUNID"
done
# any other local-ci/* context on the sha (newest of each) must be a plain pass too
SEEN=""
while IFS=$'\t' read -r ctx state desc _; do
  case "$ctx" in local-ci/*) ;; *) continue ;; esac
  case " $(echo $REQ) " in *" ${ctx#local-ci/} "*) continue ;; esac
  case " $SEEN " in *" $ctx "*) continue ;; esac
  SEEN="${SEEN:-} $ctx"
  # the release run cancels the sha's push run: its extra jobs are left "not tested: run cancelled ...", which is not a failure
  if [ "$state" = error ]; then case "$desc" in "not tested: run cancelled before this job reported"*) continue ;; esac; fi
  { [ "$state" = success ] && case "$desc" in "passed on "*) true ;; *) false ;; esac; } || refuse "$ctx on ${SHA:0:7} is $state (\"$desc\"), not a pass: every local-ci/* context of a release sha must pass"
done <<<"$ROWS"
rm -f "$SCR/ci-red"
mwrite 2 ${CARRY:+"carried=$(tr '\n' ';' <<<"$CARRY")"}
say "ok: $RUNJOBS passed on ${SHA:0:7}${CARRIED:+, carried over: $(echo $CARRIED | tr ' ' ,)}"
}

ci_failed() {
  if [ -f "$SCR/ci-red" ] && [ -f "$SD/step-4.started" ] && [ ! -f "$SD/step-4.published" ]; then
    guard_dirs
    rm -rf -- "$OUT" "$SD/step-4.started" "$SD/step-4.build" "$SD/step-2.done"
  fi
  why="$(tail -1 "$SD/ci.log")"
  case "$why" in "release-cut: step 2: "*) echo "$why" >&2; exit 1 ;; esac
  refuse "the CI check stopped"
}
job_start "$SD/ci.log" logged ci_pass
CI_PID="$JOB_PID"
if ! mhas 4 && [ ! -f "$SD/step-4.published" ] && [ ! -f "$SD/step-4.build" ]; then
  job_start "$SD/build.log" logged prepare
fi
if ! release_wait; then
  [ "$JOB_PID" != "$CI_PID" ] || ci_failed
  build_failed
fi
# CI may have finished first. Never push on a stale result.
if [ -f "$SCR/recheck" ]; then logged ci_pass >>"$SD/ci.log" || ci_failed; fi
cat "$SD/ci.log"
unmoved || refuse "the checkout moved or changed during the cut"

# ---- step 3: the public tag ----
STEP=3
if mhas 3; then say "done before (marker), skipped"; else
  PUB="$(sed -n 's/^public=//p' "$SD/step-3.pending")"
  [[ "$PUB" =~ ^[0-9a-f]{40}$ ]] && [ "$(git -C "$WORK/public" rev-parse HEAD)" = "$PUB" ] &&
    grep -qxF "public=$PUB" "$SD/step-4.build" || refuse "the snapshot and build do not match"
  logged bash "$REL/scripts/publish-public.sh" --check "$SHA" "$PUBURL" "$WORK" </dev/null >"$SCR/pp.log" 2>&1 || {
    rc=$?
    if { [ $rc = 3 ] || [ $rc = 4 ]; } && REMOTE_TAG="$(git ls-remote "$PUBURL" "refs/tags/$TAG")" && [ -z "$REMOTE_TAG" ]; then
      rm -f "$SD/step-4.build" "$SD/step-4.started" "$SD/step-3.pending"
      # the notes are the commit's message: step 1 runs again next time and takes the corrected file
      [ $rc = 3 ] || { drop_early; rm -f -- "$(mfile 1)"; }
    fi
    refuse "publish-public.sh refused: $(tail -1 "$SCR/pp.log")"
  }
  [ "$(pub_main)" = "$PUBMAIN0" ] || refuse "PUBLIC MAIN MOVED during the snapshot: it was ${PUBMAIN0:0:7}"
  REMOTE_TAG="$(git ls-remote "$PUBURL" "refs/tags/$TAG" | cut -f1)" || refuse "could not check the public tag"
  if [ -z "$REMOTE_TAG" ]; then
    git -C "$WORK/public" push -q "$PUBURL" "$PUB:refs/tags/$TAG" </dev/null 2>/dev/null || refuse "could not push the tag $TAG"
  elif [ "$REMOTE_TAG" != "$PUB" ]; then refuse "tag $TAG on the public repo is ${REMOTE_TAG:0:7}, not the commit this script made (${PUB:0:7})"; fi
  [ "$(pub_main)" = "$PUBMAIN0" ] || refuse "PUBLIC MAIN MOVED during the snapshot: it was ${PUBMAIN0:0:7}"
  mwrite 3 "public=$PUB"
  say "public commit ${PUB:0:7} tagged $TAG and pushed (main untouched)"
fi
PUB="$(mval 3 public)"

# ---- step 4: release candidate, checks ----
STEP=4
if mhas 4; then say "done before (marker), skipped"; else
  if [ ! -f "$SD/step-4.published" ]; then
    guard_dirs
    logged bash "$REL/apps/desktop/scripts/release-sign-manifest.sh" --tag "$TAG" --dir "$OUT" </dev/null >"$SCR/sign.log" 2>&1 || refuse "release-sign-manifest.sh failed: $(tail -1 "$SCR/sign.log")"
    [ "$(node -p 'require(process.argv[1]).git_sha' "$OUT/latest.json" 2>/dev/null)" = "$PUB" ] ||
      refuse "the update manifest names a different snapshot than the signed app"
    PUBARGS=("$TAG" --rc --dir "$OUT" --ci-repo "$CIREPO" --repo "$PUBREPO")
    [ -z "${RELEASE_SUMMARY_FILE:-}" ] || PUBARGS+=(--summary-file "$RELEASE_SUMMARY_FILE")
    logged "${PRIVATE_RULES[@]}" bash "$REL/apps/desktop/scripts/release-publish.sh" "${PUBARGS[@]}" </dev/null >"$SCR/rc.log" 2>&1 || refuse "release-publish.sh --rc refused: $(tail -1 "$SCR/rc.log")"
    mwrite 4.published
    say "release candidate $TAG published (prerelease, not the latest)"
    case "$(tail -1 "$SCR/rc.log")" in *"(no highlights: "*) say "$(tail -1 "$SCR/rc.log")" ;; esac
  fi
  CHECK_RELAY_IMAGE_OWNER="$(printf '%s' "${PUBREPO%%/*}" | tr '[:upper:]' '[:lower:]')" bash "$REL/scripts/check-relay-image.sh" "$VER" </dev/null >"$SCR/relay.log" 2>&1 || refuse "the relay image check failed: $(tail -1 "$SCR/relay.log")"
  say "relay image :$VER is there; point the test relay (talos-relay-test) at ghcr.io/$(printf '%s' "${PUBREPO%%/*}" | tr '[:upper:]' '[:lower:]')/talos-relay:$VER (by hand)"
  FEED1="$(feed_version)"
  [ "$FEED1" = "$FEED0" ] || refuse "FEED MOVED from $FEED0 to '${FEED1:-unreadable}'"
  [ "$(pub_main)" = "$PUBMAIN0" ] || refuse "PUBLIC MAIN MOVED from ${PUBMAIN0:0:7}"
  VIEW="$(gh release view "$TAG" --repo "$PUBREPO" --json isPrerelease,assets </dev/null 2>/dev/null)" || refuse "could not read the release $TAG"
  BAD="$(node_json 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); const n = (r.assets || []).map((a) => a.name)
    const base = "Talos-" + process.argv[1]
    const need = ["latest.json", "latest.json.sig", "Talos.dmg", "Talos-Intel.dmg", base+"-universal.zip",
      "Talos-Intel.dmg.sha256", "Talos.dmg.sha256", base+"-universal.dmg", base+"-universal.dmg.sha256"]
    const miss = need.filter((x) => !n.includes(x))
    process.stdout.write(r.isPrerelease !== true ? "it is not a prerelease" : miss.length ? "missing " + miss.join(", ") : "")' "$VER" <<<"$VIEW")" || refuse "could not read the release assets"
  [ -z "$BAD" ] || refuse "the release $TAG is wrong: $BAD"
  ZIP="$OUT/Talos-$VER-universal.zip"
  [ -f "$ZIP" ] || refuse "no built zip in $OUT"
  curl -fsSL -o "$SCR/t.zip" "https://github.com/$PUBREPO/releases/download/$TAG/$(basename "$ZIP")" 2>/dev/null || refuse "could not download the release zip"
  cmp -s "$SCR/t.zip" "$ZIP" || refuse "the downloaded zip is not the zip that was built"
  ditto -x -k "$SCR/t.zip" "$SCR/x" >/dev/null 2>&1 || refuse "could not unpack the downloaded zip"
  spctl -a -vv -t exec "$SCR"/x/*.app >"$SCR/spctl.log" 2>&1 || refuse "Gatekeeper does not accept the app: $(head -1 "$SCR/spctl.log")"
  # The app a person downloads must really start (#974): its own check, in made-up folders, for at most a minute. No window opens.
  mkdir -p "$SCR/home" || refuse "could not make a temp folder"
  HOME="$SCR/home" TALOS_APP_HOME="$SCR/home/talos" TALOS_AGENT_DIR="$SCR/home/agent" CLAUDE_CONFIG_DIR="$SCR/home/claude" \
    perl -e 'alarm shift; exec @ARGV or exit 127' 60 "$SCR/x/Talos.app/Contents/MacOS/Talos" --selftest </dev/null >"$SCR/start.log" 2>&1 \
    || refuse "the downloaded app does not start or fails its own check: $(tail -1 "$SCR/start.log")"
  check_image() {
    local name="Talos-$VER-$1.dmg" stable="$2"
    [ -f "$OUT/$name" ] || refuse "no built $name in $OUT"
    curl -fsSL -o "$SCR/t.dmg" "https://github.com/$PUBREPO/releases/download/$TAG/$stable" 2>/dev/null || refuse "could not download $stable"
    cmp -s "$SCR/t.dmg" "$OUT/$name" || refuse "the downloaded $stable is not the disk image that was built ($name)"
    spctl -a -vv -t open --context context:primary-signature "$SCR/t.dmg" >"$SCR/spctl.log" 2>&1 || refuse "Gatekeeper does not accept $name: $(head -1 "$SCR/spctl.log")"
  }
  check_image universal Talos-Intel.dmg
  check_image arm64 Talos.dmg
  mwrite 4
  say "ok: feed still $FEED0, public main unmoved, the downloads equal the built zip and both disk images, Gatekeeper accepts them, the downloaded app starts"
fi
echo "release-cut: cut done for $VER at ${SHA:0:7}. Zip: $(ls "$OUT"/*.zip 2>/dev/null | head -1). After the verify: scripts/release-cut.sh promote $VER"
