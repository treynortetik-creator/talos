# shellcheck shell=bash
# Use the gate's process groups so stopping a cut also stops a compiler or a notary wait.
. "$(dirname "${BASH_SOURCE[0]}")/gate/side-by-side.sh"
IN_LOCK=0
trap 'trap "" INT TERM HUP; jobs_stop 2>/dev/null || :; exit 130' INT TERM HUP

release_log() {
  perl -pe 'BEGIN { $|=1; @hide=grep { defined && length } @ENV{qw(TALOS_RELEASE_SIGN_ID ASC_KEY_PATH ASC_KEY_ID ASC_ISSUER_ID TALOS_RELEASE_KEY GH_TOKEN GITHUB_TOKEN)} }
    for my $s (@hide) { s/\Q$s\E/[hidden]/g }'
}

# Bash on the Mac has no wait -n. Keep the failed pid so the caller can name its log.
release_wait() {
  local p watch failed=0
  # SIGKILL skips the parent's trap. Its workers must still release the cut lock.
  (while kill -0 "$$" 2>/dev/null; do sleep 1; done; jobs_stop || :) 8>&- </dev/null >/dev/null 2>&1 &
  watch=$!
  while [ -n "${JOBS// /}" ]; do
    for p in $JOBS; do
      kill -0 "$p" 2>/dev/null && continue
      if ! job_wait "$p" 2>/dev/null; then
        JOB_PID="$p"
        JOBS="$JOBS $p"
        jobs_stop 2>/dev/null || :
        failed=1
        break 2
      fi
    done
    [ -z "${JOBS// /}" ] || sleep .2
  done
  kill "$watch" 2>/dev/null || :
  wait "$watch" 2>/dev/null || :
  wait 2>/dev/null || :
  return "$failed"
}
