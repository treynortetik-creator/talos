# scripts/ci-local/jobs-image.sh: the image job (Docker). Part of scripts/ci-local.sh, which sources it before any wait (functions and
# fixed values only, unchanged from when they were in ci-local.sh). Not run on its own.
docker_up() {
  docker info >/dev/null 2>&1 && return 0
  if [ "$(uname -s)" = Linux ]; then
    # Linux (Titan, phase B): rootless Docker, the runner user's own service
    command -v systemctl >/dev/null 2>&1 && systemctl --user start docker >/dev/null 2>&1
  elif command -v colima >/dev/null 2>&1; then
    # Docker talks to the VM of its current context: `colima-<p>` is colima's profile <p>, so that is the one to start (a plain
    # `colima start` starts the default profile, a different VM). Any other context (colima, default, none) is the default profile.
    local ctx prof=""
    ctx="$(docker context show 2>/dev/null)"
    case "$ctx" in colima-?*) prof="${ctx#colima-}" ;; esac
    # The marker stays only if this is cut off part way (a cancelled run): ci_end_run then stops the half-started VM, if it is still
    # unhealthy. It holds the profile (empty for the default one), so that stop hits the same VM. It is written only when colima says
    # the VM is down now: a VM that is up (another run's jobs use it; `docker info` failed only briefly) is never this run's to stop.
    if [ -n "$RUN_DIR" ]; then
      if [ -n "$prof" ]; then colima status --profile "$prof" >/dev/null 2>&1; else colima status >/dev/null 2>&1; fi || printf '%s' "$prof" > "$RUN_DIR/colima-start"
    fi
    # The runner kills every process that carries its job's RUNNER_TRACKING_ID when the job ends (its log: "Terminate orphan
    # process ... (colima)"). The VM's daemon must outlive this run: Docker is the owner's too. So it starts without the id.
    if [ -n "$prof" ]; then
      env -u RUNNER_TRACKING_ID colima start --profile "$prof" >/dev/null 2>&1
    else
      env -u RUNNER_TRACKING_ID colima start >/dev/null 2>&1
    fi
    [ -z "$RUN_DIR" ] || rm -f "$RUN_DIR/colima-start"
  fi
  for i in $(seq 1 30); do docker info >/dev/null 2>&1 && return 0; sleep 2; done
  return 1
}

# The image job's checks after /healthz, each a step of its own (its [step] line in the job log names it), each the same check
# as before; a failed one says what came back, so the log tells which one and why (Titan's job failed at one of them, unnamed).
image_root() { # image_root <port>: / serves the web app
  curl -fsS "localhost:$1/" | grep -q '<div id="root">' && return 0
  echo "/ did not serve the web app; it sent (first 200 bytes): $(curl -sS "localhost:$1/" 2>&1 | head -c 200)"
  return 1
}
image_me() { # image_me <port>: /api/me without a session is 401
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Test-Session: none' "localhost:$1/api/me")"
  [ "$code" = 401 ] && return 0
  echo "/api/me without a session answered $code, not 401"
  return 1
}
image_uid() { # image_uid <container>: the relay runs as uid 10001, not root
  docker exec "$1" sh -c 'grep -q "^Uid:\s*10001" /proc/1/status' && return 0
  echo "the relay does not run as uid 10001: $(docker exec "$1" sh -c 'grep "^Uid:" /proc/1/status' 2>&1)"
  return 1
}
IMAGE_CHECKS="healthz image-root image-me image-uid" IMAGE_RUN="docker-run $IMAGE_CHECKS" # for the NOT RUN lines of an image job that stopped early
job_image() {
  local log="$1" key port image="talos-relay:ci-$SHORT-s$CI_SLOT"
  printf '%s\n' "$image" > "$RUN_DIR/image" # so a cancel during the build or the run can remove it
  ci_mutex "$LOCKS" docker docker_up >> "$log" 2>&1 || { echo "docker is not running (could not start it)" >> "$log"; not_run "$log" "docker is not running" docker-build $IMAGE_RUN; return 1; }
  # From the commit, not the worktree: the other jobs are writing into the worktree while this one sends it to Docker.
  run "$log" bash -c 'set -o pipefail; git archive "$1" | docker build -f apps/relay/Dockerfile -t "$2" -' _ "$SHA" "$image" || { not_run "$log" "docker build failed" $IMAGE_RUN; return 1; }
  key="$(openssl rand -base64 32)"
  port=$((SLOT_IMAGE_PORT_BASE + RANDOM % 100))
  run "$log" docker run -d --name "$CONTAINER" -p "$port:8080" \
    -e NODE_ENV=production -e PUBLIC_ORIGIN=https://relay.example.com -e RP_ID=relay.example.com \
    -e DATA_KEY="$key" -e VAPID_PUBLIC_KEY=pub -e VAPID_PRIVATE_KEY=priv -e VAPID_SUBJECT=mailto:owner@example.com \
    "$image" || { not_run "$log" "docker run failed" $IMAGE_CHECKS; return 1; }
  for i in $(seq 1 30); do curl -fsS "localhost:$port/healthz" >/dev/null 2>&1 && break; sleep 1; done
  local ok=0
  JOB_RED=""
  job_step "$log" healthz curl -fsS "localhost:$port/healthz"
  job_step "$log" image-root image_root "$port"
  job_step "$log" image-me image_me "$port"
  job_step "$log" image-uid image_uid "$CONTAINER"
  [ -z "$JOB_RED" ] || ok=1
  docker logs "$CONTAINER" >> "$log" 2>&1
  docker rm -f "$CONTAINER" >/dev/null 2>&1
  docker image rm "$image" >/dev/null 2>&1
  return $ok
}
