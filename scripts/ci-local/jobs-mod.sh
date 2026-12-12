# scripts/ci-local/jobs-mod.sh: the mod job. Part of scripts/ci-local.sh, which sources it before any wait (functions and
# fixed values only). Not run on its own. (Browser tests are no CI job any more: ad-hoc live runs by Cyclops, docs/CI-LOCAL.md.)
# The mod job runs the real Claude CLI, and a throwaway npm copy of it over the network. It does so only on purpose: CI_MOD_REAL=1,
# which ci-runner.sh sets for a CI run and a hand run sets itself (CI_MOD_REAL=1 scripts/ci-local.sh --jobs mod). Without it, or with
# a version that is not digits.digits.digits or `latest` (an empty one once became `npm exec @anthropic-ai/claude-code@`), it refuses
# before it touches claude or npm, and the job is red with that line: a probe or a test that reaches it never reaches them.
claude_at() { # claude_at <version> <args...>: the local CLI when it is that version, else a throwaway npm copy
  local v="$1"; shift
  [ "${CI_MOD_REAL:-}" = 1 ] || { echo "claude_at: refused: the mod job runs the real claude and npm only with CI_MOD_REAL=1 (a CI run sets it; by hand: CI_MOD_REAL=1 scripts/ci-local.sh --jobs mod)"; return 1; }
  [[ "$v" == latest || "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "claude_at: refused: the Claude Code version is '$v', not digits.digits.digits or latest (plugins/talos-app-mod/CLAUDE_CODE_VERSION)"; return 1; }
  local home; home="$(mktemp -d)"
  if [ "$v" != latest ] && [ "$(claude --version 2>/dev/null | cut -d' ' -f1)" = "$v" ]; then
    HOME="$home" claude "$@"
  else
    # npm cache per slot: two `npm exec` installs into one cache's _npx folder at once can clobber each other
    HOME="$home" npm_config_cache="$CACHE/npm-s$CI_SLOT" npm exec --yes --package="@anthropic-ai/claude-code@$v" -- claude "$@"
  fi
}

job_mod() {
  local log="$1" v
  v="$(tr -d '[:space:]' < plugins/talos-app-mod/CLAUDE_CODE_VERSION)"
  run "$log" claude_at "$v" plugin validate plugins/talos-app-mod || { not_run "$log" "claude plugin validate failed" "claude plugin test"; return 1; }
  run "$log" claude_at "$v" plugin test plugins/talos-app-mod || return 1
  if [ "$LATEST" = 1 ]; then
    { run "$log" claude_at latest plugin validate plugins/talos-app-mod && run "$log" claude_at latest plugin test plugins/talos-app-mod; } \
      || echo "(advisory) latest CLI failed; not counted" >> "$log"
  fi
}
