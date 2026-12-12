# A RESUMED Main whose old login expiry was fixed outside Talos (#1453): after the dev-channels warning is answered, the pane shows the
# redrawn transcript with its old system line `∷ Login expired · Please run /login` near the top, an ordinary conversation (messages start at column 0 like the real pane's, so a later message follows the stale line), and the empty
# input box with a normal footer. It is not a sign-in screen and must never raise one.
. "$(dirname "$0")/lib.sh"
show_dialog; wait_enter
stty echo 2>/dev/null
printf '\033[2J\033[H'
printf '∷ Login expired · Please run /login\n\n❯ what is the plan for today?\n\n⏺ The plan: ship the fix, then review.\n\n'
input_box
idle
