# scripts/ci-local/jobs-nyx.sh: the nyx job (apps/nyx and apps/nyx/web, which are npm roots outside the pnpm workspace). Part of
# scripts/ci-local.sh, which sources it before any wait (functions only). Not run on its own. Nyx-owned: runs in the nyx CI job.
# Frozen installs of both roots, then typecheck (the web one is svelte-check) and the unit tests of each; no Playwright. Its tests make a database each on a disposable
# Postgres 16 with pgvector that the machine already runs: NYX_TEST_ADMIN_URL names it (the server only, no database name, the way
# apps/nyx/test/helpers.ts reads it). This script starts no database and has no default for it: Nyx's own default would aim at a
# developer's local one. Without the variable the job fails at once, before any install.
# On a Mac with colima the job first brings the VM up the way the image job does (docker_up under the docker mutex), then waits for that
# Postgres to answer (nyx_pg_wait: NYX_PG_WAIT seconds, default 90, polled every NYX_PG_POLL, default 2): the VM can be down when a run
# begins, and its Postgres container comes back some seconds after it. One that never answers is NOT RUN, and the job fails (posted failure).
# Nyx pins Node >=26.13.0 (engines, engine-strict in apps/nyx/web), newer than the Node 24 Talos pins and a runner runs by default.
# Where fnm is installed every nyx step runs under `fnm exec --using=$NYX_NODE` (default 26.13.0, which fnm must have installed);
# elsewhere the node on PATH is used. Either way the job checks the version first and fails before any install when it is too old.
# The hostile nightly's clock shift is taken out for nyx only (ci_hostile_noclock, in a subshell: the group's other jobs keep it):
# Postgres's now() is not shifted, so tests that compare JavaScript dates with DB dates fail by exactly 30 days (issue #1570).
nyx_exec() {
  (
    [ "${CI_HOSTILE:-}" != 1 ] || ci_hostile_noclock
    if command -v fnm > /dev/null 2>&1; then fnm exec --using="${NYX_NODE:-26.13.0}" "$@"; else "$@"; fi
  )
}

nyx_pg_wait() { # nyx_pg_wait <log>: 0 once Postgres at NYX_TEST_ADMIN_URL accepts connections; the URL itself is never written anywhere
  local log="$1" max="${NYX_PG_WAIT:-90}" poll="${NYX_PG_POLL:-2}" t0 now rest host port
  rest="${NYX_TEST_ADMIN_URL#*://}" rest="${rest%%[/?]*}" rest="${rest##*@}"
  case "$rest" in
    \[*\]*) host="${rest%%\]*}" host="${host#[}" port="${rest#*\]}" port="${port#:}" ;;
    *) host="${rest%%:*}" port=""; case "$rest" in *:*) port="${rest##*:}" ;; esac ;;
  esac
  : "${port:=5432}"
  t0=$(date +%s)
  while :; do
    if command -v pg_isready > /dev/null 2>&1; then pg_isready -q -h "$host" -p "$port" > /dev/null 2>&1
    else (exec 3<> "/dev/tcp/$host/$port") > /dev/null 2>&1; fi && {
      echo "Postgres reachable after $(($(date +%s) - t0))s" >> "$log"
      return 0
    }
    now=$(date +%s)
    [ $((now - t0)) -lt "$max" ] || return 1
    sleep "$poll"
  done
}

job_nyx() {
  local log="$1"
  job_tmp nyx
  # a tree without apps/nyx has nothing to test (a dispatch may name nyx for any sha): not run, said plainly, before anything else
  if [ ! -d apps/nyx ]; then
    echo "this tree has no apps/nyx: the nyx job has nothing to run" >> "$log"
    not_run "$log" "no apps/nyx in this tree" install-core install-web typecheck test
    return 1
  fi
  if [ -z "${NYX_TEST_ADMIN_URL:-}" ]; then
    echo "NYX_TEST_ADMIN_URL is not set: the nyx job needs a disposable Postgres 16 with pgvector (server URL, no database name)" >> "$log"
    not_run "$log" "NYX_TEST_ADMIN_URL is not set" install-core install-web typecheck test
    return 1
  fi
  # The VM can be down when the run begins (the image job's docker_up boots it): bring it up the same way, under the same mutex, then
  # wait for its Postgres, which comes back on its own a little later. Only where colima is the backend (a Mac); elsewhere nothing changes.
  if [ "$(uname -s)" != Linux ] && command -v colima > /dev/null 2>&1; then
    ci_mutex "$LOCKS" docker docker_up >> "$log" 2>&1 || echo "docker_up: Docker did not come up; waiting for Postgres anyway" >> "$log"
  fi
  if ! nyx_pg_wait "$log"; then
    echo "NOT RUN: Postgres not reachable after ${NYX_PG_WAIT:-90} s" >> "$log"
    not_run "$log" "Postgres not reachable after ${NYX_PG_WAIT:-90} s" install-core install-web typecheck test
    return 1
  fi
  # Nyx's Docker suites (edge, deploy, backup) skip on their own where `sudo -n docker` does not work: a run that skips them silently
  # would read green without them, so the job fails here unless NYX_CI_NO_DOCKER=1 says so.
  if [ "${NYX_CI_NO_DOCKER:-}" = 1 ]; then
    echo "Docker coverage skipped: NYX_CI_NO_DOCKER=1 (the Docker suites of Nyx are not run)" >> "$log"
  elif ! run "$log" sudo -n docker info; then
    echo "sudo -n docker info failed: Nyx's Docker suites would skip silently. Fix Docker for this user, or set NYX_CI_NO_DOCKER=1 to run without them" >> "$log"
    not_run "$log" "sudo -n docker info failed" install-core install-web typecheck test
    return 1
  fi
  if ! run "$log" nyx_exec node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 26 || (a === 26 && b >= 13) ? 0 : 1)'; then
    echo "Nyx needs Node >= 26.13.0: install it with fnm (fnm install ${NYX_NODE:-26.13.0}), or put it first on PATH" >> "$log"
    not_run "$log" "Node >= 26.13.0 not found" install-core install-web typecheck test
    return 1
  fi
  run "$log" nyx_exec npm ci --prefix apps/nyx || { not_run "$log" "npm ci failed" install-web typecheck test; return 1; }
  run "$log" nyx_exec npm ci --prefix apps/nyx/web || { not_run "$log" "npm ci failed" typecheck test; return 1; }
  run "$log" nyx_exec npm run typecheck --prefix apps/nyx || { not_run "$log" "typecheck failed" test; return 1; }
  run "$log" nyx_exec npm run typecheck --prefix apps/nyx/web || { not_run "$log" "web typecheck failed" test; return 1; }
  run "$log" nyx_exec npm test --prefix apps/nyx -- --maxWorkers="$CI_WORKERS" || return 1
  run "$log" nyx_exec npm test --prefix apps/nyx/web # unit tests only: no Playwright
}

# nyx_here: is this machine set up for the nyx job? Only a machine with NYX_TEST_ADMIN_URL set is: the default list and the plan
# add nyx only there, so any other machine neither runs nor posts local-ci/nyx (and the verdict, which needs the context only when it
# was posted, never waits for it). A run that names `--jobs nyx` does not ask: job_nyx fails loudly without the variable.
nyx_here() { [ -n "${NYX_TEST_ADMIN_URL:-}" ]; }

# nyx_default: a default run (no --jobs, not --quick) whose plan did not name the jobs (NYX_PLANNED unset: --full, no plan, a plan
# that timed out or came back empty, a forced desktop run) runs nyx beside the five when the commit's tree has apps/nyx, as the
# plan does when it cannot compare. Nyx is never added to a run that named its jobs, whose other machine owns it, or on a machine
# not set up for it (nyx_here).
nyx_default() {
  nyx_here || return 0
  [ "$JOBS_SET" = 0 ] && [ "$QUICK" = 0 ] && [ -z "${NYX_PLANNED:-}" ] || return 0
  git rev-parse -q --verify "$SHA:apps/nyx" > /dev/null 2>&1 || return 0
  case ",${CI_REMOTE_JOBS:-}," in *,nyx,*) return 0 ;; esac
  WANT+=(nyx)
}
