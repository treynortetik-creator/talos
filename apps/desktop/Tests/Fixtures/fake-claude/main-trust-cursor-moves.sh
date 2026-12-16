# Main on the folder-trust dialog as the real CLI 2.1.345 drew it on a Mac with no tmux (issue 1577): a first start with the hooks warning, its
# words placed by cursor-column moves (CSI n G) with no spaces between them, then the burst of terminal queries (kitty-graphics APC, private
# OSC 7501) and silence. SYNTHETIC text in the shape of the capture. FAKE_TRUST_DIR_FILE names a file holding the folder it names (read at start). Every key is logged
# (FAKE_DLG_KEYLOG: ENTER, UP, DOWN, ESC, ESC:<two bytes>, CHAR:<c>); nothing here answers the dialog.
. "$(dirname "$0")/lib.sh"
keylog() { [ -z "${FAKE_DLG_KEYLOG:-}" ] || printf '%s\n' "$1" >> "$FAKE_DLG_KEYLOG"; }
E=$'\033'
dir=/home/alex/agent
[ -z "${FAKE_TRUST_DIR_FILE:-}" ] || dir=$(cat "$FAKE_TRUST_DIR_FILE")
stty -echo -icanon min 1 time 0 2>/dev/null
printf '%s7%s[r%s8%s[?25l%s[?2004h\r\r\n' "$E" "$E" "$E" "$E" "$E"
printf '%s[38;2;255;193;7m%s%s[39m\r\r\n' "$E" "$(printf '─%.0s' $(seq 1 100))" "$E"
printf '%s[2G%s[1mAccessing%s[12Gworkspace:%s[22m\r\r\n\r\r\n' "$E" "$E" "$E" "$E"
printf '%s[2G%s[1m%s%s[22m\r\r\n\r\r\n' "$E" "$E" "$dir" "$E"
printf '%s[2GQuick%s[8Gsafety%s[15Gcheck:\r\r\n\r\r\n' "$E" "$E" "$E"
printf '%s[2G⚠%s[4GThis%s[9Gfolder%s[16Gconfigures%s[27Ghooks\r\r\n\r\r\n' "$E" "$E" "$E" "$E" "$E"
printf '%s[2G%s[38;2;177;185;249m❯%s[4GNo,%s[8Gexit%s[39m\r\r\n' "$E" "$E" "$E" "$E" "$E"
printf '%s[4GYes,%s[9GI%s[11Gtrust%s[17Gthis%s[22Gfolder\r\r\n\r\r\n' "$E" "$E" "$E" "$E" "$E"
printf '%s[2Genter%s[8Gto%s[11Gconfirm%s[19G·%s[21Gesc%s[25Gto%s[28Gcancel\r\r\n' "$E" "$E" "$E" "$E" "$E" "$E" "$E"
printf '%s[1C%s[4A%s]11;?\a%s[c%s[>0q%s[?u%s]7501;?\a%s[<u%s[>5u%s[?2026$p%s_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA%s\\%s[16t%s[?1016$p' \
  "$E" "$E" "$E" "$E" "$E" "$E" "$E" "$E" "$E" "$E" "$E" "$E" "$E" "$E"
while true; do
  IFS= read -rsn1 ch || exit 0
  case "$ch" in
    "") keylog ENTER ;;
    $'\033')
      IFS= read -rsn2 -t 1 seq
      case "$seq" in
        "[A"|"OA") keylog UP ;;
        "[B"|"OB") keylog DOWN ;;
        "") keylog ESC ;;
        *) keylog "ESC:$seq" ;;
      esac ;;
    *) keylog "CHAR:$ch" ;;
  esac
done
