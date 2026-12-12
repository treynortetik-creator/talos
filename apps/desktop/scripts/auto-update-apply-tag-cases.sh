#!/usr/bin/env bash
# The release-tag cases of auto-update-apply-test.sh: --prepare --version X.Y.Z fetches only refs/tags/mac-v<X.Y.Z> so `git describe` names the
# release. Not run alone: the test sources it right after the first prepare case, so it shares that file's trees (A, B), fresh/prepare,
# head_is, ORIGIN, T and ok/bad.
# the release's tag (issue: "bridge up" read mac-v0.1.24-1-g...): with --version the clone gets ONLY mac-v<version>, so `git describe` names the release
# (the tags are made AFTER the clone, as a release tag is: a fresh clone would carry them all)
fresh; git -C "$ORIGIN" tag mac-v9.9.20 "$B"; git -C "$ORIGIN" tag v9.9.60 "$A"
prepare --version 9.9.20 --repo-url "$ORIGIN"; rc=$?
if [ "$rc" = 0 ] && head_is "$B" && [ "$(git -C "$T/co" rev-parse 'refs/tags/mac-v9.9.20^{commit}' 2>/dev/null)" = "$B" ] \
  && ! git -C "$T/co" rev-parse --verify --quiet refs/tags/v9.9.60 >/dev/null; then
  ok "prepare --version: the release's own tag (mac-v<version>) is fetched, and no other tag"
else bad "prepare --version: exit $rc, tag $(git -C "$T/co" tag -l 'mac-v9.9.20' 'v9.9.60' | tr '\n' ' '), out: $(cat "$T/out.log")"; fi
# a tag that names another commit is not kept (the name would lie), and the prepare still succeeds
fresh; git -C "$ORIGIN" tag mac-v9.9.21 "$A"
prepare --version 9.9.21 --repo-url "$ORIGIN"; rc=$?
if [ "$rc" = 0 ] && head_is "$B" && ! git -C "$T/co" rev-parse --verify --quiet refs/tags/mac-v9.9.21 >/dev/null; then
  ok "prepare --version: a tag that does not name the release's commit is dropped"
else bad "prepare --version (wrong tag): exit $rc, tags: $(git -C "$T/co" tag -l 'mac-v9.9.21')"; fi
# no such tag in the public repo: the prepare goes on
fresh; prepare --version 9.9.99 --repo-url "$ORIGIN"; rc=$?
[ "$rc" = 0 ] && head_is "$B" && ok "prepare --version with no such tag: still prepared" || bad "prepare --version (no tag): exit $rc"
fresh; prepare --version 9.9 --repo-url "$ORIGIN"; rc=$?
[ "$rc" = 64 ] && ok "prepare --version that is not X.Y.Z: exit 64" || bad "prepare --version 9.9: exit $rc"
# a mac-v<version> tag that is already in the clone and names another commit (a wrong earlier fetch) is replaced by the real one
fresh; git -C "$ORIGIN" tag mac-v9.9.22 "$B"; git -C "$T/co" tag mac-v9.9.22 "$A"
prepare --version 9.9.22 --repo-url "$ORIGIN"; rc=$?
if [ "$rc" = 0 ] && head_is "$B" && [ "$(git -C "$T/co" rev-parse 'refs/tags/mac-v9.9.22^{commit}' 2>/dev/null)" = "$B" ]; then
  ok "prepare --version: a local tag of that name on another commit is replaced by the release's"
else bad "prepare --version (wrong local tag): exit $rc, tag at $(git -C "$T/co" rev-parse --short 'refs/tags/mac-v9.9.22^{commit}' 2>/dev/null)"; fi
# and with no tag in the public repo, the wrong local one is dropped (a name that lies is worse than none)
fresh; git -C "$T/co" tag mac-v9.9.23 "$A"
prepare --version 9.9.23 --repo-url "$ORIGIN"; rc=$?
if [ "$rc" = 0 ] && ! git -C "$T/co" rev-parse --verify --quiet refs/tags/mac-v9.9.23 >/dev/null; then
  ok "prepare --version: a wrong local tag with no real one to fetch is removed"
else bad "prepare --version (wrong local tag, none public): exit $rc"; fi

