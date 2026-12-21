# The dev-channel dialog as Claude Code 2.1.347 really wrote it (../real-2.1.347-direct/$FAKE_RAW.raw, the raw pty bytes with its
# synchronized update, its cursor moves and its trailing terminal queries), wait for Enter, the notice, idle.
. "$(dirname "$0")/lib.sh"
stty -echo 2>/dev/null
cat "$(dirname "$0")/../real-2.1.347-direct/${FAKE_RAW:-resume}.raw"
wait_enter; print_notice; idle
