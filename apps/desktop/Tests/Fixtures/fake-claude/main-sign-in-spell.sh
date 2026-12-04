# Main at (and away from) Claude's sign-in screen. The screen on the pane is whatever the test writes into "$FAKE_STATE_DIR/screen" (one word,
# read about five times a second, drawn again only when it changes): `login-method` (the real sign-in screen, ../real-first-start-2.1.322),
# `login-hint` (the real signed-out hint under the box), `blank` (an empty pane), `boot` (a line of start-up text), `theme` (the real theme
# picker) or `ready` (Claude's empty input box, signed in). With no file it draws FAKE_FS_START (default `login-method`). Keys are only read and dropped.
. "$(dirname "$0")/lib.sh"
here="$(cd "$(dirname "$0")" && pwd)"
real="$here/../real-first-start-2.1.322"
draw() { printf '\033[2J\033[H'; awk 'NR>1{printf "\r\n"} {printf "%s", $0}' "$1"; }
show() {
  case "$1" in
    login-method) draw "$real/login-method.txt" ;;
    login-hint) draw "$real/not-logged-in.txt" ;;
    theme) draw "$real/theme.txt" ;;
    blank) printf '\033[2J\033[H' ;;
    boot) frame " Starting Claude Code..." ;;
    ready) frame " > hello"; printf '\n'; input_box ;;
  esac
}
stty -echo -icanon min 1 time 0 2>/dev/null
# keys are read in the background (this bash has no fractional read timeout) and only logged: a key that reaches the pane is a failure of the test
( while IFS= read -rsn1 k; do [ -z "${FAKE_DLG_KEYLOG:-}" ] || printf 'KEY\n' >> "$FAKE_DLG_KEYLOG"; done ) &
cur=""
while :; do
  want="$(cat "$FAKE_STATE_DIR/screen" 2>/dev/null)"; want="${want:-${FAKE_FS_START:-login-method}}"
  if [ "$want" != "$cur" ]; then cur="$want"; show "$cur"; fi
  sleep 0.2
done
