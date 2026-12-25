# install-first-commit.sh: sourced by the root ./install.sh (never run on its own). Step 4's git repository and commits in the agent folder.
# It reads install.sh's own variables (DRY, ALREADY, UNFINISHED, KIT, AGENT_DIR), uses its say/did/skip/plan/fail helpers, and sets
# NO_FIRST_COMMIT=1 when the first commit was tried and failed: Talos works without it, so that never stops the install (#2206).

old_placeholder() {   # stdin is the placeholder CLAUDE.md of an earlier release, byte for byte (the sums are in render-default.py)
  local s; s="$(shasum -a 256 2>/dev/null || sha256sum 2>/dev/null)" || return 1
  s="${s%% *}"; [ "${#s}" = 64 ] && grep -q "^OLD_PLACEHOLDER_SHA256 = .*\"$s\"" "$KIT/scripts/render-default.py"
}

# The installer's own commits must not depend on how the owner set git up for their own work: a global gitignore that lists .claude/ or
# CLAUDE.md made `git add` fail, and commit signing can need a passphrase nobody can type here. Both are answered for these commands
# only; the owner's git settings are never changed.
# The folder's own .gitignore always counts. The owner's global one is passed over for CLAUDE.md, and for the folders only when this run made
# them, so they hold just what the kit put there: in a folder from before this run (a finished agent, or an install that stopped part-way) it
# may be what keeps a private file (.claude/settings.local.json) out.
stage_agent_files() (   # a subshell: the cd stays in here
  cd "$AGENT_DIR" || exit 1
  for p in memory wiki .claude CLAUDE.md; do
    [ -e "$p" ] || continue
    own=(); if [ "$p" = CLAUDE.md ] || [ "$ALREADY$UNFINISHED" = 00 ]; then own=(-c core.excludesFile=/dev/null); fi
    # --no-index: without it git calls a folder with tracked files not ignored, and then `git add` refuses it
    if git ${own[@]+"${own[@]}"} check-ignore -q --no-index -- "$p"; then
      # ignored: only what git already tracks. With nothing tracked there, a newer git refuses `add -u`, and the whole commit was lost
      tracked="$(git ls-files -- "$p")" || exit 1
      [ -z "$tracked" ] || git add -u -- "$p" || exit 1
    else git ${own[@]+"${own[@]}"} add -- "$p" || exit 1; fi
  done
)
commit_agent_files() {   # $1: the message
  # asked where the commit is made: an identity set only for another repository (repo-local, includeIf) is none here
  local id=(-c commit.gpgsign=false)
  [ -n "$(git -C "$AGENT_DIR" config user.name 2>/dev/null)" ] || id+=(-c user.name=Talos)
  [ -n "$(git -C "$AGENT_DIR" config user.email 2>/dev/null)" ] || id+=(-c user.email=talos@example.com)
  git -C "$AGENT_DIR" "${id[@]}" commit -qm "$1"
}
# After a commit: names the folders of which the owner's global gitignore (not the folder's own) kept something out.
say_left_out() {
  local p out="" hid=(ls-files --others --ignored --exclude-standard --)
  for p in memory wiki .claude; do
    [ "$(git -C "$AGENT_DIR" "${hid[@]}" "$p" 2>/dev/null | wc -l)" -eq "$(git -C "$AGENT_DIR" -c core.excludesFile=/dev/null "${hid[@]}" "$p" 2>/dev/null | wc -l)" ] || out="$out${out:+, }$p"
  done
  [ -z "$out" ] || say "   left out of that commit: what your global gitignore hides in $out"
}
first_commit_step() {
  HAS_COMMIT=0; NO_FIRST_COMMIT=0
  if [ "$DRY" != 1 ] && [ -d "$AGENT_DIR/.git" ] && git -C "$AGENT_DIR" rev-parse --verify -q HEAD >/dev/null 2>&1; then HAS_COMMIT=1; fi
  # The day-zero commit made over the placeholder (an install that stopped before the render): once the files are rendered they
  # are committed, on this run or, if this one stopped before here, on the next.
  RECOMMIT=0
  # Only over the installer's own commit: HEAD is still "day zero", never a commit the owner made.
  if [ "$HAS_COMMIT" = 1 ] && [ "$(git -C "$AGENT_DIR" log -1 --format=%s 2>/dev/null)" = "day zero" ] \
    && { git -C "$AGENT_DIR" show HEAD:CLAUDE.md 2>/dev/null | cmp -s - "$KIT/CLAUDE.md" || git -C "$AGENT_DIR" show HEAD:CLAUDE.md 2>/dev/null | old_placeholder; } \
    && ! cmp -s "$AGENT_DIR/CLAUDE.md" "$KIT/CLAUDE.md"; then RECOMMIT=1; fi
  # The first commit failed and the weekly snapshot ran before this rerun: it commits only the notes, so CLAUDE.md and .claude still wait. Only
  # while the snapshot made every commit and none ever held CLAUDE.md: an owner who commits here themselves decides what goes in.
  if [ "$HAS_COMMIT" = 1 ] && [ -f "$AGENT_DIR/CLAUDE.md" ] && [ "$(git -C "$AGENT_DIR" log --format=%s 2>/dev/null | grep -cv '^weekly snapshot ')" = 0 ] \
    && [ -z "$(git -C "$AGENT_DIR" log -1 --format=%h -- CLAUDE.md 2>/dev/null)" ] \
    && ! git -C "$AGENT_DIR" -c core.excludesFile=/dev/null check-ignore -q --no-index -- CLAUDE.md; then RECOMMIT=1; fi
  if [ "$RECOMMIT" = 1 ]; then
    if stage_agent_files && { git -C "$AGENT_DIR" diff --cached --quiet || commit_agent_files "day zero: the default CLAUDE.md and memory files"; }; then
      did "committed the rendered CLAUDE.md and memory files in $AGENT_DIR"; say_left_out
    else
      echo "   note: the rendered CLAUDE.md and memory files could not be committed in $AGENT_DIR (git's message is above). Talos works without that commit. To make it, fix what git named and run ./install.sh again." >&2
    fi
  elif [ "$HAS_COMMIT" = 1 ]; then skip "git repository with a first commit in the agent folder"
  elif ! git --version >/dev/null 2>&1; then say "   skipped: the first git commit (no git here; Talos does not need it, and the weekly snapshot makes one once git exists)"
  elif [ "$DRY" = 1 ]; then plan "git init + a first commit in $AGENT_DIR (the kit's verify-install asks for it)"
  else
    if [ ! -d "$AGENT_DIR/.git" ]; then
      ( cd "$AGENT_DIR" && git init -q ) || fail 1 "git init failed in $AGENT_DIR."
      did "ran git init in $AGENT_DIR"
    fi
    if stage_agent_files && commit_agent_files "day zero"; then did "first git commit in $AGENT_DIR"; say_left_out
    else
      NO_FIRST_COMMIT=1
      echo "   note: the first git commit failed in $AGENT_DIR (git's message is above). Talos works without it; the folder only has no undo history yet. To make it, fix what git named and run ./install.sh again: it retries the commit." >&2
    fi
  fi
}
