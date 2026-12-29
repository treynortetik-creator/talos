#!/usr/bin/env bash
# Try both kinds of ACL edits in one throwaway checkout. No fixture is executed.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CHECK="$HERE/keychain-acl-check.sh"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/apps" || exit 1
touch "$T/apps/fixture" || exit 1
git -C "$T" init -q && git -C "$T" add apps/fixture || exit 1
check_fixture() {
  printf '%s\n' "$2" > "$T/apps/fixture"
  bash "$CHECK" "$T" >/dev/null 2>&1
  [ "$?" = "$1" ] || bad "$3"
}
check_fixture 1 'let r = SecKeychainItemSetAccess(item, access)' "unguarded ACL change passed"
check_fixture 0 '// TALOS_KEYCHAIN_ACL_TESTS
let r = SecKeychainItemSetAccess(item, access)' "guarded ACL change failed"
check_fixture 1 'security set-generic-password-partition-list -S apple: -s svc k.keychain' "partition list change passed"
check_fixture 1 'security add-generic-password -a me -s svc -T /bin/ls k.keychain' "trusted app change passed"
check_fixture 0 'security add-generic-password -a me -s svc -w x k.keychain' "plain add failed"
bash "$CHECK" >/dev/null 2>&1 && ok "the real repo passes" || bad "the real repo fails (run keychain-acl-check.sh)"
[ $fail = 0 ] && echo "keychain-acl-check-test: all passed" || { echo "keychain-acl-check-test: FAILED" >&2; exit 1; }
