# Main or a thread session on the agent's three questions shown as tabs, drawn from the REAL 2.1.332 captures (../real-2.1.332-ask-tabs). The screen changes
# only on the keys measured there: the arrows move between tabs, a digit picks and moves on, the free-text row's digit focuses the field (typed words show
# in it, Enter picks them), and `1` on the review tab submits. Every key is logged (FAKE_DLG_KEYLOG): DIGIT:<n>, LEFT, RIGHT, ENTER, ESC, TEXT:<field>.
#   FAKE_TABS_SWAP=<file>   when that file appears, the second question reads differently from then on (another ask than the card's)
#   FAKE_TABS_PARK=<file>   when that file appears, somebody has moved the first tab's cursor down to its text field: any key then types into it,
#                           logged FIELD:<char>
. "$(dirname "$0")/lib.sh"
here="$(cd "$(dirname "$0")" && pwd)"
R="$here/../real-2.1.332-ask-tabs"
keylog() { [ -z "${FAKE_DLG_KEYLOG:-}" ] || printf '%s\n' "$1" >> "$FAKE_DLG_KEYLOG"; }
# from the prompt's frame rule down, without the trailing spaces a redraw left in the capture
rows() { awk '/^─/{p=1} p' "$R/$1.txt" | sed 's/ *$//'; }
parked=
park() {
  sed -e 's/^❯ 1\. Red/  1. Red/' -e "s/^  3\. Type something\./❯ 3. ${buf:-Type something.}/" -e 's/to navigate · Esc/to navigate · ctrl+g to edit in VS Code · Esc/'
}
draw() {
  printf '\033[2J\033[H'
  rows "$state" | { if [ -n "$parked" ]; then park; else cat; fi; } | { if [ -n "${FAKE_TABS_SWAP:-}" ] && [ -f "$FAKE_TABS_SWAP" ]; then sed 's/Which size do you want?/Which weight do you want?/'; else cat; fi; } |
    awk -v t="$buf" -v typed="$([ "$state" = tab2-typed ] && echo 1)" 'typed { sub(/extra large please/, t) } NR>1{printf "\r\n"} {printf "%s", $0}'
}
if [ -n "${TALOS_APP_WORKER_THREAD:-}" ]; then
  d="$TALOS_APP_HOME/workers/$TALOS_APP_WORKER_THREAD"; mkdir -p "$d"
  printf '{"v":1,"thread_id":"%s","pid":%d,"at":"2026-10-30T00:00:00.000Z"}\n' "$TALOS_APP_WORKER_THREAD" "$$" > "$d/ready"
fi
stty -echo -icanon min 1 time 0 2>/dev/null
state=tab1; buf=
draw
go() { state="$1"; draw; }
while true; do
  if [ -z "$parked" ] && [ -n "${FAKE_TABS_PARK:-}" ] && [ -f "$FAKE_TABS_PARK" ] && [ "$state" = tab1 ]; then parked=1; draw; fi
  IFS= read -rsn1 -t 1 ch || continue
  if [ -n "$parked" ] && [ "$ch" != $'\033' ] && [ -n "$ch" ]; then keylog "FIELD:$ch"; buf="$buf$ch"; draw; continue; fi
  case "$ch" in
    $'\033')
      IFS= read -rsn2 -t 1 seq
      case "$seq" in
        "[C"|"OC") keylog RIGHT; case "$state" in tab1) go tab2 ;; tab2) go tab3 ;; tab3) go review-unanswered ;; esac ;;
        "[D"|"OD") keylog LEFT; case "$state" in review-unanswered) go tab3 ;; tab3) go tab2 ;; tab2) go tab1 ;; esac ;;
        "") keylog ESC ;;
        *) keylog "ESC:$seq" ;;
      esac ;;
    "")
      if [ "$state" = tab2-typed ]; then keylog "TEXT:$buf"; keylog ENTER; go tab3-after-typed; else keylog ENTER; fi ;;
    *)
      case "$state" in
        tab2-field-focused|tab2-typed) buf="$buf$ch"; go tab2-typed ;;
        *)
          keylog "DIGIT:$ch"
          case "$state $ch" in
            "tab1 2") go tab2-after-pick1 ;;
            "tab2-after-pick1 4") go tab2-field-focused ;;
            "tab3-after-typed 1") go review-answered ;;
            "review-answered 1") printf '\033[2J\033[H'; input_box; while IFS= read -rsn1 _; do keylog KEY; done; exit 0 ;;
          esac ;;
      esac ;;
  esac
done
