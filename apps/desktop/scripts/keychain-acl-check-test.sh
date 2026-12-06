#!/usr/bin/env bash
# Tests keychain-acl-check.sh on text fixtures in temp git repos (they are only grepped, never run): an unguarded call (refused), a guarded one
# (passes), a comment-only mention (passes), a security CLI partition-list line (refused), a read of an ACL (passes), and the real repo (passes).
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CHECK="$HERE/keychain-acl-check.sh"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fail=1; }
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkrepo() { # mkrepo <name> <file> <content>: a tracked file in a fresh repo
  mkdir -p "$T/$1/apps/x"; printf '%s\n' "$3" > "$T/$1/apps/x/$2"
  git -C "$T/$1" init -q && git -C "$T/$1" add -A
}
mkrepo unguarded A.swift 'let r = SecKeychainItemSetAccess(item, access)'
mkrepo guarded B.swift '// runs only with TALOS_KEYCHAIN_ACL_TESTS=1
let r = SecKeychainItemSetAccess(item, access)'
mkrepo comment C.swift '// never call SecACLSetContents here
let x = 1'
mkrepo cli d.sh 'security set-generic-password-partition-list -S apple: -s svc k.keychain'
mkrepo add e.sh 'security add-generic-password -a me -s svc -T /bin/ls k.keychain'
mkrepo read F.swift 'SecAccessCopyMatchingACLList(a, kSecACLAuthorizationDecrypt); SecACLCopyContents(acl, &apps, &d, &s)'
mkrepo plainadd g.sh 'security add-generic-password -a me -s svc -w x k.keychain'
out="$(bash "$CHECK" "$T/unguarded" 2>&1)"; rc=$?
[ $rc = 1 ] && ok "an unguarded call is refused" || bad "unguarded call got exit $rc"
case "$out" in *"A.swift:1"*) ok "message names file:line" ;; *) bad "message lacks file:line: $out" ;; esac
bash "$CHECK" "$T/guarded" >/dev/null 2>&1 && ok "a guarded call passes" || bad "guarded call refused"
bash "$CHECK" "$T/comment" >/dev/null 2>&1 && ok "a comment-only mention passes" || bad "comment refused"
bash "$CHECK" "$T/cli" >/dev/null 2>&1; [ $? = 1 ] && ok "a CLI partition-list line is refused" || bad "partition-list line passed"
bash "$CHECK" "$T/add" >/dev/null 2>&1; [ $? = 1 ] && ok "add-generic-password -T is refused" || bad "add with -T passed"
bash "$CHECK" "$T/read" >/dev/null 2>&1 && ok "reading an ACL is not flagged" || bad "ACL read flagged"
bash "$CHECK" "$T/plainadd" >/dev/null 2>&1 && ok "add-generic-password without -T/-A passes" || bad "plain add flagged"
bash "$CHECK" "$T/none" >/dev/null 2>&1; [ $? = 64 ] && ok "a missing root is a usage error" || bad "missing root passed"
bash "$CHECK" >/dev/null 2>&1 && ok "the real repo passes" || bad "the real repo fails (run keychain-acl-check.sh)"
[ $fail = 0 ] && echo "keychain-acl-check-test: all passed" || { echo "keychain-acl-check-test: FAILED" >&2; exit 1; }
