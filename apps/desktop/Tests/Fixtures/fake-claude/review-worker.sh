# Review fixture (PR #68 review): a thread session with knobs. Never Claude Code. Every FAKE_RV_* is optional.
# FAKE_RV_NOISE=<comma list of threads>: print output until FAKE_RV_QUIET exists (a turn in progress: "busy").
# FAKE_RV_QUIET_ONCE=1: the first run to see FAKE_RV_QUIET consumes it (deletes it), so only that run goes quiet.
# FAKE_RV_SIGLOG=<file>: log a SIGTERM and exit. FAKE_RV_EXIT_AFTER: exit 3 N seconds after ready.
# FAKE_RV_BOX_DELAY=<seconds>: draw the input box this long after ready.
# FAKE_RV_DIALOG=<file>: once this file exists, draw a question with a cursor (a dialog that appears while live). With FAKE_RV_DIALOG_GONE=<file>
# the dialog goes away when that file exists, and the input box is back.
# FAKE_RV_READY_FILE=<file>: write `ready` only once this file exists (a start that is still "starting"). FAKE_RV_BOX_FILE=<file>: draw the
# input box only once this file exists (the box is not on the pane yet). FAKE_RV_ECHO_BOX=1: the input box shows what is typed into it,
# as Claude's does (raw tty, one key at a time, Backspace deletes); a line ends at Enter and only then goes to the typed log.
# Ctrl-U empties the box in one redraw (no half-cleared frame). Also with it, all off by default:
# FAKE_RV_BLANK_BSPACE=<seconds>: the Backspace that empties the box is followed by a blank screen (no box) for this long, then the empty
# box, as a redraw caught mid-way is (the text frames before it, and the blank, are the same on every run).
# FAKE_RV_EMPTY_ENTER_LOG=<file>: an Enter that arrives with the box empty (it sends nothing) is logged here, one line each.
# FAKE_RV_STATUS=<seconds>: repaint a status line on the row under the box's footer every N seconds, with text that changes each time
# ("Talos: Sonnet 5 | 7d: 20%": the status line Talos sets in every thread session, WorkerUsage, which repaints when usage changes). No turn, no key: the only thing on the pane that moves.
. "$(dirname "$0")/lib.sh"
T="$TALOS_APP_WORKER_THREAD"
noisy=""
case ",${FAKE_RV_NOISE:-}," in *",$T,"*) noisy=1 ;; esac
# The box is drawn with the cursor in its input row, so the tty's echo of a typed line lands in the box, as Claude draws it (lib.sh
# `typing_box`). A noisy session writes its output on row 1, above the box, not at the cursor. `plain`: reads its lines and nothing else.
plain=""
[ -z "$noisy" ] && [ -z "${FAKE_RV_SIGLOG:-}" ] && [ -z "${FAKE_RV_EXIT_AFTER:-}" ] && plain=1
# DIALOG_GONE redraws the box over a line that may be half typed (Claude's box shows its typed text again; the tty's cooked
# buffer cannot), so it runs the echo loop below, which draws the box from what is typed.
[ -n "${FAKE_RV_DIALOG_GONE:-}" ] && [ -n "$plain" ] && FAKE_RV_ECHO_BOX=1
box=input_box
[ -z "${FAKE_RV_ECHO_BOX:-}" ] && box=typing_box
box_back() {  # the screen cleared, the box drawn again
  if [ -n "${FAKE_RV_ECHO_BOX:-}" ]; then mkdir -p "$TALOS_APP_HOME/workers/$T"; : > "$TALOS_APP_HOME/workers/$T/redraw"  # the key loop draws it
  else printf '\033[2J\033[H\n'; $box; fi
}
[ -n "${FAKE_RV_SIGLOG:-}" ] && trap 'echo "$T term" >> "$FAKE_RV_SIGLOG"; exit 0' TERM
[ -n "${FAKE_WORKER_ENV_LOG:-}" ] && env | sort > "$FAKE_WORKER_ENV_LOG.$T"
if [ -n "${FAKE_RV_DIALOG:-}" ]; then
  # FAKE_RV_DIALOG_GONE=<file>: once this file exists the dialog is answered, the screen clears and the input box is drawn again
  ( until [ -f "$FAKE_RV_DIALOG" ] || ! fake_alive; do sleep 0.1; done; [ "$box" != typing_box ] || printf '\033[3B\033[1G'  # below the box, as the cursor was
    printf '\n \342\235\257 1. Yes, I trust this folder\n   2. No, exit\n'
    [ -n "${FAKE_RV_DIALOG_GONE:-}" ] || exit 0
    until [ -f "$FAKE_RV_DIALOG_GONE" ] || ! fake_alive; do sleep 0.1; done; box_back ) &
fi
[ -n "${FAKE_RV_READY_FILE:-}" ] && until [ -f "$FAKE_RV_READY_FILE" ] || ! fake_alive; do sleep 0.1; done
d="$TALOS_APP_HOME/workers/$T"
mkdir -p "$d"
printf '{"v":1,"thread_id":"%s","pid":%d,"at":"2026-10-30T00:00:00.000Z"}\n' "$T" "$$" > "$d/ready"
if [ -n "${FAKE_RV_STATUS:-}" ]; then  # row 6: under the footer, the last row of the box's layout (lib.sh `input_box`)
  ( n=19; while fake_alive; do n=$(( (n + 1) % 101 )); printf '\0337\033[6;1H\033[2K  Talos: Sonnet 5 | 7d: %d%%\0338' "$n"; sleep "$FAKE_RV_STATUS"; done ) &
fi
[ -n "${FAKE_RV_BOX_DELAY:-}" ] && sleep "$FAKE_RV_BOX_DELAY"  # ready is written first, so a slow machine shows the box late
[ -n "${FAKE_RV_BOX_FILE:-}" ] && until [ -f "$FAKE_RV_BOX_FILE" ] || ! fake_alive; do sleep 0.1; done
printf '\n'; $box
if [ -n "${FAKE_RV_ECHO_BOX:-}" ]; then
  # one whole screen per key, so a read of the pane never catches the box half drawn
  rule='────────────────────────────────────────────────'
  buf=""
  blanked=""
  draw() {
    printf '\033[2J\033[H\n%s\n\342\235\257\302\240%s \n%s\n  \342\217\265\342\217\265 auto mode on (shift+tab to cycle)\n' "$rule" "$buf" "$rule"
  }
  stty -echo -icanon min 1 time 0 2>/dev/null
  while :; do
    IFS= read -rsn1 -t 1 ch; rc=$?
    if [ "$rc" -ne 0 ]; then  # a second without a key (bash 3.2 gives 1 for that, not 142): was the box asked for again (box_back)?
      [ -f "$TALOS_APP_HOME/workers/$T/redraw" ] && rm -f "$TALOS_APP_HOME/workers/$T/redraw" && draw
      continue
    fi
    case "$ch" in
      "")
        if [ -n "$buf" ]; then printf '%s %s\n' "$T" "$buf" >> "${FAKE_TYPED_LOG:-/dev/null}"
        elif [ -n "${FAKE_RV_EMPTY_ENTER_LOG:-}" ]; then printf '%s\n' "$T" >> "$FAKE_RV_EMPTY_ENTER_LOG"; fi
        buf="" ;;
      $'\177'|$'\b')
        buf="${buf%?}"
        if [ -n "${FAKE_RV_BLANK_BSPACE:-}" ] && [ -z "$buf" ] && [ -z "$blanked" ]; then
          blanked=1; printf '\033[2J\033[H'; sleep "$FAKE_RV_BLANK_BSPACE"
        fi ;;
      $'\025') buf="" ;;
      *) buf="$buf$ch" ;;
    esac
    draw
  done
  idle
fi
if [ -n "$plain" ]; then
  log_typed_lines  # logs "$TALOS_APP_WORKER_THREAD <line>", the same as "$T <line>"
  idle
fi
exec 3<&0
( while IFS= read -r line <&3; do printf '%s %s\n' "$T" "$line" >> "${FAKE_TYPED_LOG:-/dev/null}"; printf '\033[2J\033[H\n'; typing_box; done ) &
if [ -n "$noisy" ]; then
  q="${FAKE_RV_QUIET:-/nonexistent}"; ( while :; do if [ -f "$q" ]; then [ -n "${FAKE_RV_QUIET_ONCE:-}" ] && rm -f "$q"; break; fi; printf '\033%s\033[1;1Hworking\033%s' 7 8; sleep 0.1; done ) &
fi
if [ -n "${FAKE_RV_EXIT_AFTER:-}" ]; then
  # FAKE_RV_EXIT_ON: a file path; the exit waits for that file to exist (the test's own go, not a time) instead of sleeping
  if [ -n "${FAKE_RV_EXIT_ON:-}" ]; then while [ ! -f "$FAKE_RV_EXIT_ON" ]; do sleep 0.05; done; else sleep "$FAKE_RV_EXIT_AFTER"; fi
  kill $(jobs -p) 2>/dev/null
  exit 3
fi
while :; do
  sleep "${FAKE_MAX_LIFETIME:-600}" &
  wait $!
  exit 0
done
