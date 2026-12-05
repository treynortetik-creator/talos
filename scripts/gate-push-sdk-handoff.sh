# Sourced by gate-push.sh --from, only for a handoff built on sdk. Such a handoff is never rebased onto main (that would drag the
# whole sdk branch there); it lands by a plain `git push <remote> <tip>:refs/heads/sdk`. That push runs the pre-push hook and gate
# of the TREE IT IS PUSHED FROM, which is the handoff's own, so before anyone is told to run it this proves the handoff leaves the
# push path as sdk has it, and that the private-list scan was done. Always ends in a refusal: the push itself is the lander's.
# Uses gate-push.sh's refuse, say, stamp_ok, ROUTE_HINT, TRACK, REMOTE, FROM, HANDOFF_SHA and path-fold.sh.

sdk_handoff_refuse() {
  local sdk="refs/remotes/$REMOTE/sdk" pats f rc common why
  # a fast-forward on sdk: the push then replays nothing and its hook runs files that differ from sdk's only by the net diff
  git merge-base --is-ancestor "$sdk" "$HANDOFF_SHA" 2>/dev/null ||
    refuse "$FROM is built on sdk but is not a fast-forward on the current $REMOTE/sdk: merge the current sdk into the handoff and hand it off again"
  # the net diff against sdk, matched with main's list, folded (the same list and matching as the check for a main handoff). No
  # hit means the tip's hook and gate files are sdk's own, so the plain push runs sdk's checks, not the handoff's.
  pats="$(git show "$TRACK:scripts/gate-inputs.txt" 2>/dev/null)" && [ -n "$pats" ] ||
    refuse "no gate-inputs list (scripts/gate-inputs.txt) on $REMOTE/main: what $FROM may change cannot be told, so it is not landed"
  f="$(path_fold_git <(printf '%s\n' "$pats") diff -z --name-only --no-renames "$sdk" "$HANDOFF_SHA" --)"
  rc=$?
  [ "$rc" = 0 ] || [ "$rc" = 1 ] || refuse "what $FROM changes could not be checked against the gate-inputs list (exit $rc): it is not landed"
  [ "$rc" != 0 ] ||
    refuse "$FROM changes the push path ($f, a gate input: scripts/gate-inputs.txt), so it is not landed as a handoff. $ROUTE_HINT"
  # the private-list scan, as for a main handoff: this machine has the list, or Delphi's personal-ok stamp is on the remote for this tip
  common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || common=""
  if [ ! -f scripts/personal-denylist.txt ] && { [ -z "$common" ] || [ ! -f "$(dirname "$common")/scripts/personal-denylist.txt" ]; } &&
    [ -z "${CHECK_EXTRA_RULES:-}" ]; then
    why="$(stamp_ok "$HANDOFF_SHA")" ||
      refuse "landing a handoff needs the private list (scripts/personal-denylist.txt): this machine has none${why:+ and $why}, so another one lands it"
  fi
  refuse "$FROM is built on sdk and checks out: land it with git push $REMOTE $HANDOFF_SHA:refs/heads/sdk, not --from (which rebases onto main and would drag the whole sdk branch there)"
}
