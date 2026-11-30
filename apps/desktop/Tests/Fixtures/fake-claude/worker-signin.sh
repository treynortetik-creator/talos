# A thread session that is signed out until FAKE_AUTH_OK exists: Claude Code's footer under its input box ends with
# `Not logged in · Run /login` (hand-drawn, SYNTHETIC, after the real 2.1.318 shape). Started again once the file is there, it is
# an ordinary ready session.
. "$(dirname "$0")/lib.sh"
d="$TALOS_APP_HOME/workers/$TALOS_APP_WORKER_THREAD"
mkdir -p "$d"
printf '{"v":1,"thread_id":"%s","pid":%d,"at":"2026-10-30T00:00:00.000Z"}\n' "$TALOS_APP_WORKER_THREAD" "$$" > "$d/ready"
printf '\n'
if [ -f "${FAKE_AUTH_OK:?}" ]; then
  typing_box
else
  input_box
  printf '  \342\217\265\342\217\265 auto mode on \302\267 Not logged in \302\267 Run /login\n'
fi
log_typed_lines
idle
