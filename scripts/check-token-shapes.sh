#!/usr/bin/env bash
# Refuses a provider token shape in a tracked file, so a push-protection block on the public repo is caught here first.
#
#   scripts/check-token-shapes.sh                 scan every tracked text file (lockfiles and binaries skipped)
#   scripts/check-token-shapes.sh --base <rev>    scan only the lines added since <rev>: tracked changes (committed, staged or not)
#
# Exit 0: clean. Exit 1: a hit; each prints as "path:line" and never the matched text. Exit 2: bad usage, or a tool
# (git, grep) failed, so the scan could not finish: never read exit 2 as clean.
# Fix a hit by building the value at run time (join a prefix and parts) so the file holds no whole shape.
# The one allow route is scripts/token-shapes-allow.txt: reviewed entries, tab separated:
#   path <TAB> sha256 of the line's text <TAB> reason
# It is meant to stay empty. Plain bash 3.2 and POSIX tools only (no GNU-only options), so it runs the same on macOS and Linux.
set -u
export LC_ALL=C

base=""
case "${1:-}" in
  "") ;;
  --base) [ $# -eq 2 ] && [ -n "$2" ] || { echo "usage: check-token-shapes.sh [--base <rev>]" >&2; exit 2; }; base=$2 ;;
  *) echo "usage: check-token-shapes.sh [--base <rev>]" >&2; exit 2 ;;
esac

# A real tab: BSD sed writes a plain "t" for \t in a replacement.
tab=$(printf '\t')
root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "check-token-shapes: not in a git work tree" >&2; exit 2; }
cd "$root" || exit 2
work=$(mktemp -d "${TMPDIR:-/tmp}/check-token-shapes.XXXXXX") || { echo "check-token-shapes: no temp folder" >&2; exit 2; }
trap 'rm -rf "$work"' EXIT
allow="scripts/token-shapes-allow.txt"
skip='(^|/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Package\.resolved|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock)$|\.lock$'
# What may stand before a shape: a line start, a non-alphanumeric, or a written-out \n, \r or \t escape.
b='(^|[^A-Za-z0-9]|\\[nrt])'
# One alternative per provider, each as close to the real shape as is practical.
pats=(
  'xox[abposr]-[0-9A-Za-z-]{6,}'                                        # Slack bot, user and other tokens
  'xapp-[0-9A-Za-z-]{10,}'                                              # Slack app-level token
  'hooks\.slack\.com/services/[A-Za-z0-9/_-]{8,}'                       # Slack incoming webhook
  "${b}gh[pousr]_[A-Za-z0-9]{36,}"                                      # GitHub classic tokens
  'github_pat_[A-Za-z0-9_]{22,}'                                        # GitHub fine-grained token
  'glpat-[0-9A-Za-z_-]{8,}'                                             # GitLab personal access token
  "${b}(AKIA|ASIA)[0-9A-Z]{16}([^0-9A-Za-z]|\$)"                        # AWS access key id
  "${b}AIza[0-9A-Za-z_-]{35}"                                           # Google API key
  "${b}(sk|rk)_(live|test)_[0-9A-Za-z]{10,}"                            # Stripe secret and restricted keys
  "${b}sk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}"                   # OpenAI (also catches the sk-ant- form)
  "${b}sk-ant-[A-Za-z0-9_-]{10,}"                                       # Anthropic
  "${b}npm_[A-Za-z0-9]{36}([^0-9A-Za-z]|\$)"                            # npm access token
  '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----'                   # PEM / PGP private key header
  "${b}(AC|SK)[0-9a-f]{32}([^0-9A-Za-z]|\$)"                            # Twilio account sid and api key sid
  "${b}SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}"                      # SendGrid
  "${b}key-[0-9a-f]{32}([^0-9A-Za-z]|\$)"                               # Mailgun
  "${b}[MNO][A-Za-z0-9_-]{23,25}\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27,38}" # Discord bot token
  'eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*'          # JWT: header.payload.signature
)
pat=""; for p in "${pats[@]}"; do pat="${pat:+$pat|}($p)"; done

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d' ' -f1; else shasum -a 256 | cut -d' ' -f1; fi; }

fail() { echo "check-token-shapes: $1" >&2; return 2; }

# Candidate stream: path <TAB> line number <TAB> text. Returns 2 if a tool failed.
cand() {
  local r
  if [ -n "$base" ]; then
    git rev-parse --verify --quiet "$base^{commit}" >/dev/null || { fail "unknown base: $base"; return 2; }
    git diff -U0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ --diff-filter=AMCR "$base" -- >"$work/diff" 2>"$work/err" ||
      { fail "git diff failed"; return 2; }
    # h is 1 between a "diff --git" line and its first "@@": only there is a "+++ " line a header.
    skip="$skip" awk '
      /^diff --git / { h = 1; f = ""; next }
      /^@@ / { h = 0; s = $0; sub(/^@@ -[0-9,]+ \+/, "", s); sub(/[ ,].*$/, "", s); n = s + 0; next }
      h && /^\+\+\+ / { f = substr($0, 7); sub(/\t$/, "", f); if (f == "/dev/null" || f ~ ENVIRON["skip"]) f = ""; next }
      h { next }
      /^\+/ { if (f != "") printf "%s\t%d\t%s\n", f, n, substr($0, 2); n++ }' "$work/diff" || { fail "awk failed"; return 2; }
  else
    # git grep searches the tracked files of the work tree on its own threads: one process, no file list. (BSD grep over the whole
    # alternation, file by file through xargs, took half a minute on a Mac.) A tracked file deleted from the work tree is skipped
    # without a word, as it has no text to hold a token. Exit 0 is a hit, 1 none; any other exit, or anything on stderr, fails closed.
    # -z writes path NUL line NUL text, with the path unquoted, so a colon or quote in a path cannot shift the fields
    # (a shifted record printed the matched text). -I means no text holds a NUL; a tab in the text stays in the last field.
    git -c core.quotePath=false -c color.grep=false grep -z -I -n --no-color -E -e "$pat" >"$work/out" 2>"$work/err"
    r=$?
    { [ ! -s "$work/err" ] && { [ "$r" = 0 ] || [ "$r" = 1 ]; }; } || { fail "git grep failed (exit $r)"; return 2; }
    tr '\000' '\011' <"$work/out" >"$work/rows" || { fail "tr failed"; return 2; }
    # the skip list, by the path field
    skip="$skip" awk -F "$tab" 'BEGIN { s = ENVIRON["skip"] } $1 !~ s' "$work/rows" || { fail "awk failed"; return 2; }
  fi
  return 0
}

hits=$(cand; echo "rc=$?")
rc=${hits##*rc=}; hits=${hits%rc=*}
[ "$rc" = 0 ] || exit 2

found=0
while IFS= read -r rec; do
  [ -n "$rec" ] || continue
  file=${rec%%"$tab"*}; rest=${rec#*"$tab"}; lineno=${rest%%"$tab"*}; text=${rest#*"$tab"}
  printf '%s\n' "$text" | grep -q -E -e "$pat"; r=$?
  [ "$r" = 1 ] && continue
  [ "$r" = 0 ] || { echo "check-token-shapes: grep failed (exit $r)" >&2; exit 2; }
  h=$(printf '%s' "$text" | sha)
  if [ -f "$allow" ] && grep -v '^#' "$allow" | awk -F'\t' -v f="$file" -v h="$h" '$1 == f && $2 == h { ok = 1 } END { exit !ok }'; then
    continue
  fi
  echo "$file:$lineno"
  found=1
done <<EOF2
$hits
EOF2

if [ "$found" = 1 ]; then
  echo "check-token-shapes: a line above holds a provider token shape. Build the value at run time instead (see the header of this script)." >&2
  exit 1
fi
exit 0
