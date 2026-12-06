#!/usr/bin/env bash
# Refuses a tracked file that changes a keychain access list or partition list unless it sits behind the opt-in TALOS_KEYCHAIN_ACL_TESTS.
# Why: a probe that changed an item's access list on a throwaway keychain put a password dialog on the owner's screen that no password
# cleared and Cancel did not close (the app had to be force-quit). Changing an ACL is never part of a default run.
# Usage: keychain-acl-check.sh [repo root]   exit 0 clean, 1 an unguarded change found, 64 bad use.
# Scans `git ls-files` under apps/, packages/ and scripts/ (text files only). Skipped: comment-only lines, *.md, this script and its test.
# A file with a hit passes only if it also holds the token TALOS_KEYCHAIN_ACL_TESTS. Reading an ACL (SecAccessCopyMatchingACLList,
# SecACLCopyContents) is fine and never flagged. Prints file:line and the line's number only, never a secret.
set -uo pipefail
ROOT="${1:-$(cd "$(dirname "$0")/../../.." && pwd)}"
[ -d "$ROOT" ] || { echo "keychain-acl-check: usage: keychain-acl-check.sh [repo root]" >&2; exit 64; }
TOKEN="TALOS_KEYCHAIN_ACL_TESTS"
API='SecKeychainItemSetAccess(WithPassword)?|SecACLSetContents|SecACLCreateWithSimpleContents|SecACLCreateFromSimpleContents|SecACLRemove|SecAccessCreate(WithOwnerAndACL)?|SecTrustedApplicationCreateFromPath'
KEY='kSecAttrAccess([^A-Za-z]|$)'
CLI='set-(generic|internet)-password-partition-list|set-key-partition-list'
ADD='add-(generic|internet)-password[^#]*[[:space:]]-[TA]([[:space:]]|$)'
PATTERN="($API|$KEY|$CLI|$ADD)"
cd "$ROOT" || exit 64
FILES="$(git ls-files -- apps packages scripts 2>/dev/null)" || { echo "keychain-acl-check: $ROOT is not a git checkout: nothing could be checked" >&2; exit 64; }
bad=0
while IFS= read -r f; do
  case "$f" in *.md|apps/desktop/scripts/keychain-acl-check.sh|apps/desktop/scripts/keychain-acl-check-test.sh) continue ;; esac
  [ -f "$f" ] || continue
  # Comment-only lines (// # * /* -- ) are not changes; a hit is a line that is left after dropping them.
  hits="$(LC_ALL=C grep -I -n -E -e "$PATTERN" -- "$f" 2>/dev/null | LC_ALL=C grep -v -E '^[0-9]+:[[:space:]]*(//|#|\*|/\*|--)' )"
  [ -n "$hits" ] || continue
  LC_ALL=C grep -q -F -e "$TOKEN" -- "$f" 2>/dev/null && continue
  while IFS= read -r h; do
    echo "keychain-acl-check: $f:${h%%:*}: changes a keychain access or partition list without $TOKEN; put it behind that opt-in (@Test(.enabled(if: KeychainACLTests.allowed)) in Swift) or remove it" >&2
    bad=1
  done <<< "$hits"
done <<< "$FILES"
[ "$bad" = 0 ] || exit 1
echo "keychain-acl-check: ok"
