# Sourced by the root install.sh: the sealed kit release step (ensure_sealed_kit). Uses its say/plan/skip/did helpers and $KIT, $AGENT_DIR, $DRY.
# The sealed kit release (VENDOR/current -> releases/<v>): agent threads take their permission hook only from it. The kit installer
# makes one for a new agent; an agent that already existed, or a `current` that was lost, has none. plugin-release.py ensure builds and
# activates it only when `current` is missing or dangling (a `current` on another release is the owner's, left alone), and does
# nothing when it is already right. It finds the folder the same way the thread hook does. A failure is said, and the install goes on.
ensure_sealed_kit() {
  ENSURE=(python3 "$KIT/scripts/plugin-release.py" ensure --source "$KIT")
  ENSURE_CMD="python3 $(printf '%q' "$KIT/scripts/plugin-release.py") ensure --source $(printf '%q' "$KIT")"
  # Every agent, whatever its file layout: the thread hook reads only the sealed release, and the old-layout move (repair-agent-folder)
  # needs one to exist before it can happen.
  if [ "$DRY" = 1 ]; then
    if EN_OUT="$("${ENSURE[@]}" --dry-run 2>&1)"; then plan "sealed kit release: $EN_OUT"
    else plan "sealed kit release: it could not be checked ($EN_OUT)"; fi
  elif EN_OUT="$("${ENSURE[@]}" 2>&1)"; then
    # exit status alone decides failure. Only a line that says a release was built or activated is a change; the no-op line, a
    # "current stays on ..." note and a "sealed with other content" note are notes and leave "Nothing to change" true.
    while IFS= read -r _l; do
      [ -n "$_l" ] || continue
      if [ "$_l" = "the sealed kit release is already active" ]; then skip "$_l"
      elif [[ "$_l" =~ ^kit\ release\ .*\ (built\ and\ activated|built|activated)$ ]]; then say "   ok: $_l"; did "sealed kit release: $_l"
      else say "   note: $_l"; fi
    done <<< "$EN_OUT"
  else
    EN_OUT="$(printf '%s\n' "$EN_OUT" | tail -1)"
    say "   Agent threads won't start until the sealed kit is set up: ${EN_OUT:-the release step stopped and said nothing}"
    say "   Fix it, then run: $ENSURE_CMD"
  fi
}
