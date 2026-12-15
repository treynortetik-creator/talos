#!/usr/bin/env bash
# Sourced by auto-update-apply-test.sh (it needs that file's fresh, prepare, res, head_is, ok and bad, and $T $A $B $ORIGIN).
# --release-version (#1458): a checkout on an OLDER public release that is not in the history (a sibling) moves forward, but only when
# `git ls-remote` of --repo-url names its commit by a mac-vX.Y.Z tag of a lower version; the checkout's own tags and refs are never believed
sib() {  # a sibling of A: its own commit, in the checkout (and in the public repo when $1 is a tag name)
  git -C "$T/co" checkout -q --detach "$A"; echo "sib $RANDOM" > "$T/co/sib.txt"; git -C "$T/co" add sib.txt; git -C "$T/co" commit -qm sib; S="$(git -C "$T/co" rev-parse HEAD)"
  [ -z "${1:-}" ] || git -C "$T/co" push -q "$ORIGIN" "$S:refs/tags/$1" || { bad "setup: could not push the tag $1 (every case uses a tag name of its own)"; return 1; }
  git -C "$T/co" rev-parse -q --verify "$S^{commit}" >/dev/null || { bad "setup: no sibling commit"; return 1; }
  [ -z "${1:-}" ] || [ "$(git -C "$ORIGIN" rev-parse "refs/tags/$1^{commit}")" = "$S" ] || { bad "setup: the public repo's $1 is not this sibling"; return 1; }
}
fresh; sib mac-v0.1.21; prepare --repo-url "$ORIGIN" --release-version 0.1.26; rc=$?
[ "$rc" = 0 ] && head_is "$B" && ok "prepare: a sibling that is the commit of mac-v0.1.21 moves forward for an app of 0.1.26" || bad "sibling release: exit $rc, result $(res)"
fresh; sib; git -C "$T/co" tag mac-v0.1.20 "$S" || bad "setup: could not plant the local tag"; prepare --repo-url "$ORIGIN" --release-version 0.1.26; rc=$?
[ "$rc" = 20 ] && head_is "$S" && [ "$(res)" = '{"v":1,"ok":false,"step":"prepare","why":"local-commits"}' ] && ok "prepare: a tag that only the checkout has proves nothing" || bad "planted tag: exit $rc, result $(res)"
fresh; sib mac-v0.1.30; prepare --repo-url "$ORIGIN" --release-version 0.1.26; rc=$?
[ "$rc" = 20 ] && head_is "$S" && ok "prepare: a release of a HIGHER version than the app is not caught up from" || bad "higher release: exit $rc, result $(res)"
fresh; sib mac-v0.1.19; prepare --repo-url "$ORIGIN"; rc=$?
[ "$rc" = 20 ] && head_is "$S" && ok "prepare: with no --release-version a sibling is local-commits as before" || bad "no release version: exit $rc, result $(res)"
fresh; sib mac-v0.1.18; prepare --repo-url "/nonexistent/never" --release-version 0.1.26; rc=$?
[ "$rc" = 20 ] && head_is "$S" && ok "prepare: when the tag list cannot be asked for, a sibling is refused (fail closed)" || bad "ls-remote fails: exit $rc, result $(res)"
# a checkout on a PRERELEASE tag (mac-v0.1.29) updating to the next release (0.1.30): the release being moved to is the --release-version
fresh; sib mac-v0.1.29; prepare --repo-url "$ORIGIN" --version 0.1.30 --release-version 0.1.30; rc=$?
[ "$rc" = 0 ] && head_is "$B" && ok "prepare: a checkout on mac-v0.1.29 moves to release 0.1.30" || bad "prerelease to release: exit $rc, result $(res)"
fresh; sib; prepare --repo-url "$ORIGIN" --version 0.1.30 --release-version 0.1.30; rc=$?
[ "$rc" = 20 ] && head_is "$S" && [ "$(res)" = '{"v":1,"ok":false,"step":"prepare","why":"local-commits"}' ] && ok "prepare: a real local commit (no release tag) is still refused for 0.1.30" || bad "local commit: exit $rc, result $(res)"
fresh; sib mac-v0.1.35; prepare --repo-url "$ORIGIN" --version 0.1.35 --release-version 0.1.35; rc=$?
[ "$rc" = 20 ] && head_is "$S" && ok "prepare: a commit tagged with the release's own version is not a lower release" || bad "same version tag: exit $rc, result $(res)"
# the way back: a sibling prepared and then a failed swap must end restored on the sibling, with the arguments the app builds for the swap
fresh; sib mac-v0.1.28; prepare --repo-url "$ORIGIN" --version 0.1.30 --release-version 0.1.30; : > "$STUBLOG"
INSTALL_RC=9 bash "$APPLY" --swap --checkout "$T/co" --commit "$B" --to "$S" --zip "$ZIP" --sha256 "$PIN" --team ABCDE12345 --dest "$DEST" \
  --result "$T/result.json" --version 0.1.30 --repo-url "$ORIGIN" --release-version 0.1.30 >"$T/out.log" 2>&1; rc=$?
[ "$rc" = 21 ] && head_is "$S" && [ "$(res)" = '{"v":1,"ok":false,"step":"swap","why":"app_check","restored":true}' ] && ok "swap: a failed install after a sibling was prepared puts the checkout back on the sibling" || bad "sibling swap fails: exit $rc, head $(git -C "$T/co" rev-parse --short HEAD), result $(res)"
