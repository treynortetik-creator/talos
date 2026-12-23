# Sourced by install.sh (not run alone): what an agent folder from an older Talos needs.
#
# is_v1_kit DIR      the folder is a kit 1.x agent with no .talos-version that leads anywhere: the kit's own files either way.
#                    The full copy (CLAUDE.md, memory/, hooks/, scripts/) with one file only the kit ships: SETUP-INTERVIEW.md, APPLE-NOTES.md,
#                    hooks/_talos_common.py or scripts/talos-jobs.py. The four names alone are an owner's own project (#2210), and what
#                    follows replaces files. Or a thinner copy that still carries the kit's marker: a VERSION file, hooks/ and
#                    SETUP-INTERVIEW.md, APPLE-NOTES.md or hooks/_talos_common.py. A VERSION file and hooks/ alone are not enough (any
#                    project has those). A link still counts, so the carry step can name it and refuse: it never writes through a
#                    link. The same rule is in apps/bridge/src/kit-marker.ts, apps/bridge/scripts/install.sh and
#                    AgentFolderSetup.kit1Version (the Mac app).
# old_repair         with the owner's yes: install this clone's packages, then `talos-app repair-agent-folder --yes` (the talos-app
#                    server in .mcp.json, start-talos.sh, process files, hooks) and `talos-app adopt --yes`, with or without a terminal.
#                    Needs js_install, JS_INSTALL_WORDS, CLI, AGENT_DIR and REPO from install.sh, and its fail().

is_v1_kit() {
  [ ! -e "$1/.talos-version" ] || return 1
  local full=0
  [ -f "$1/CLAUDE.md" ] && [ -d "$1/memory" ] && [ -d "$1/hooks" ] && [ -d "$1/scripts" ] && full=1
  if [ "$full" = 1 ] && [ -f "$1/scripts/talos-jobs.py" ]; then return 0; fi
  { [ "$full" = 1 ] || { [ -f "$1/VERSION" ] && [ -d "$1/hooks" ]; }; } &&
    { [ -f "$1/SETUP-INTERVIEW.md" ] || [ -f "$1/APPLE-NOTES.md" ] || [ -f "$1/hooks/_talos_common.py" ]; }
}

# no_session: the update runs from the Talos app or the owner's own shell, never an agent session (it can re-pin the guards).
# Called before the first write, so a refused run leaves nothing behind.
no_session() {
  [ -z "${CLAUDECODE:-}${TALOS_APP_WORKER_NONCE:-}" ] || fail 1 "This update is run by the Talos app or by you, not from an agent session. Nothing was changed."
}

# old_plan: the stamped path's exit 10 shows what the repair would do (its dry run: the plan, a phone pairing it would drop, hooks it would
# remove), when this clone's packages are there to run it; always says which clone this is.
old_plan() {
  echo "This clone is $REPO." >&2
  if [ -f "$REPO/node_modules/.modules.yaml" ] && [ -d "$REPO/apps/bridge/node_modules" ]; then
    "${CLI[@]}" repair-agent-folder "$AGENT_DIR" --no-layout 2>&1 | sed 's/^/   /' || true
  fi
}

old_repair() {
  no_session
  js_install || fail 1 "$JS_INSTALL_WORDS failed in $REPO. Nothing in $AGENT_DIR was changed."
  # --no-layout: the plugin move has no install.sh backup here (the carry's rollback does not cover it); `talos update` moves the layout
  "${CLI[@]}" repair-agent-folder "$AGENT_DIR" --yes --no-layout || fail 1 "talos-app repair-agent-folder failed (its line is above)."
  "${CLI[@]}" adopt --agent-dir "$AGENT_DIR" --yes || fail 1 "talos-app adopt failed (its line is above)."
}
