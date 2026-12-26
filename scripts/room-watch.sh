#!/usr/bin/env bash
# Looks how much room this machine has left: free disk space and available memory. For the fleet's own machines, not part of the app.
#
#   scripts/room-watch.sh once   [options]            one look: one line in the machine's file; a warning when something is short
#   scripts/room-watch.sh loop <seconds> [options]    a look every <seconds>, until the first warning: then it ends with that number
#                                                     (at most 600, or a fast fall is never seen)
#   scripts/room-watch.sh status [--out <folder>]     every machine's last line in one table; "OLD" after 15 minutes without a line
#
#   --machine <name>   this machine's fleet name (or TALOS_MACHINE); never guessed from the host name
#   --out <folder>     where the files are, one per machine (~/Talos-shared/state/room)
#   --disk <GB>        warn when a drive has less free (25)
#   --memory <GB>      warn when less memory is available (3)
#   --folder <path>    one more folder whose growth is watched, besides the usual ones (may be given more than once)
#
# Exit: 0 enough room; 10 disk short; 11 memory short; 12 both; 13 a drive lost more than 5 GB in 10 minutes and is not short yet;
# 1 something could not be read or written; 64 wrong use.
#
# It ONLY LOOKS: it deletes nothing, ends no process (only its own du, when that takes too long), sends nothing and installs no timer.
# It writes <out>/<machine>.tsv (time in UTC, free GB per drive, available memory in GB; the last 7 days) and, never in the shared
# folder, the folder sizes to compare with (replaced after 30 minutes at the earliest) in ~/.cache/talos-room-watch.
# GB is 1024^3 bytes. bash 3.2, BSD and GNU tools, perl.
set -uo pipefail
export LC_ALL=C
TAB="$(printf '\t')"
KEEP=604800 STALE=900 FALL_GB=5 FALL_SECONDS=600
DU_SECONDS=10       # the longest a folder may take to measure; what is not done by then is named
MEASURE_EVERY=1800  # while all is well the folders are measured this often, so a warning has something to compare with

die() { echo "room-watch: $1" >&2; exit "${2:-64}"; }
usage() { sed -n '2,/^# 1 something/s/^# \{0,1\}//p' "$0"; }
is_num() { printf '%s' "$1" | grep -Eqx '[0-9]+([.][0-9]+)?'; }
less() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a + 0 < b + 0) }'; }
bounded() { perl -e 'alarm shift; exec @ARGV or exit 127' "$@"; } # bounded <seconds> <command>: a sick drive must not hang the look
utc() { perl -MPOSIX=strftime -e 'print strftime("%Y-%m-%dT%H:%M:%SZ", gmtime $ARGV[0])' "$1"; }
span() { if [ "$1" -lt 7200 ]; then echo "$(($1 / 60 + 1)) min"; else echo "$(($1 / 3600)) h"; fi; }

MODE="${1:-}"
[ $# -eq 0 ] || shift
EVERY=0
case "$MODE" in
  once | status) ;;
  loop)
    EVERY="${1:-}"
    printf '%s' "$EVERY" | grep -Eqx '[1-9][0-9]{0,5}' || die "loop wants a number of seconds"
    shift ;;
  -h | --help) usage; exit 0 ;;
  *) usage >&2; exit 64 ;;
esac
OUT="$HOME/Talos-shared/state/room" MACHINE="${TALOS_MACHINE:-}" DISK_MIN=25 MEM_MIN=3 EXTRA=()
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 is unknown or needs a value"
  case "$1" in
    --machine) MACHINE="$2" ;;
    --out) OUT="$2" ;;
    --disk) is_num "$2" || die "--disk wants a number of GB"; DISK_MIN="$2" ;;
    --memory) is_num "$2" || die "--memory wants a number of GB"; MEM_MIN="$2" ;;
    --folder) [ -d "$2" ] || die "--folder: no such folder: $2"; EXTRA+=("${2%/}") ;;
    *) die "unknown option $1" ;;
  esac
  shift 2
done

show_status() {
  local f rows=""
  for f in "$OUT"/*.tsv; do
    case "$f" in *.sync-conflict-*) continue ;; esac
    [ -s "$f" ] && rows="$rows$(basename "$f" .tsv)$TAB$(tail -n 1 "$f")
"
  done
  [ -n "$rows" ] || { echo "No machine has written a line in $OUT yet."; return 0; }
  printf '%s' "$rows" | awk -F '\t' -v now="$(date +%s)" -v stale="$STALE" '
    # seconds since 1970 of a UTC time; stock awk has no mktime
    function epoch(t,  p, y, m) {
      split(t, p, /[-T:Z]/); y = p[1]; m = p[2] + 0
      if (m <= 2) { y--; m += 12 }
      return (365 * y + int(y / 4) - int(y / 100) + int(y / 400) + int((153 * (m - 3) + 2) / 5) + p[3] - 719469) * 86400 + p[4] * 3600 + p[5] * 60 + p[6]
    }
    BEGIN { printf "%-12s %-14s %-12s %s\n", "MACHINE", "LAST LOOK", "MEMORY GB", "FREE DISK GB" }
    NF != 4 { printf "%-12s its last line cannot be read\n", $1; next }
    {
      s = now - epoch($2); if (s < 0) s = 0
      age = s < 7200 ? int(s / 60) " min ago" : int(s / 3600) " h ago"
      printf "%-12s %-14s %-12s %s%s\n", $1, age, $4, $3, (s > stale ? "   OLD: not known now" : "")
    }'
}
if [ "$MODE" = status ]; then show_status; exit 0; fi

[ -n "$MACHINE" ] || die "say which machine this is: --machine <name>, or TALOS_MACHINE"
printf '%s' "$MACHINE" | grep -Eqx '[a-z][a-z0-9-]{0,31}' || die "the machine name must be one lowercase word (letters, digits, -)"
command -v perl > /dev/null || die "perl is needed" 1
FILE="$OUT/$MACHINE.tsv"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/talos-room-watch"
SIZES="$CACHE/$MACHINE.sizes"
mkdir -p "$OUT" "$CACHE" || die "cannot make $OUT or $CACHE" 1
WORK="$(mktemp -d "${TMPDIR:-/tmp}/room-watch.XXXXXX")" || die "cannot make a temp folder" 1
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM

# Linux inside Windows: its own disk is one file on the Windows drive, so BOTH can run out.
DRIVES=(/)
WINDOWS=0
if grep -qi microsoft /proc/version 2> /dev/null; then WINDOWS=1; DRIVES+=(/mnt/c); fi

free_gb() { # free_gb <drive>: nothing when it cannot be read, or when nothing is mounted there
  bounded 10 df -kP "$1" 2> /dev/null | awk -v d="$1" 'NR == 2 && substr($0, length($0) - length(d)) == " " d {
    for (i = 2; i < NF; i++) if ($i ~ /^[0-9]+%$/) { printf "%.1f", $(i - 1) / 1048576; exit } }'
}
memory_gb() {
  if [ -r /proc/meminfo ]; then
    awk '$1 == "MemAvailable:" { printf "%.1f", $2 / 1048576 }' /proc/meminfo
  else
    # As Activity Monitor counts it: everything but the programs' own pages, the system's and the compressed ones.
    vm_stat | awk -v total="$(sysctl -n hw.memsize)" '
      NR == 1 { for (i = 1; i < NF; i++) if ($i == "of") page = $(i + 1) }
      { n = $NF + 0 }
      /^Anonymous pages/ || /^Pages wired down/ || /^Pages occupied by compressor/ { used += n; seen++ }
      /^Pages purgeable/ { used -= n }
      END { if (total && page && seen == 3) printf "%.1f", (total - used * page) / 1073741824 }'
  fi
}

# The three programs that hold the most memory, all processes of one name together (twelve test workers are one cause, not twelve).
top_memory() {
  ps -A -o rss=,comm= | awk '
    { kb = $1; sub(/^ *[0-9]+ +/, ""); sub(/.*\//, ""); if ($0 != "") { sum[$0] += kb; n[$0]++ } }
    END { for (p in sum) printf "%d\t%s (%s%.1f GB)\n", sum[p], p, (n[p] > 1 ? n[p] " processes, " : ""), sum[p] / 1048576 }' |
    sort -rn | head -n 3 | cut -f 2- | awk '{ printf "%s%s", (NR > 1 ? ", " : ""), $0 }'
}

# The places that usually fill up, one path a line. A temp folder that lives in memory takes no disk space and is left out.
folders() {
  local d
  {
    printf '%s\n' "$HOME/.cache" ${EXTRA[@]+"${EXTRA[@]}"}
    if [ "$(uname)" = Darwin ]; then
      printf '%s\n' "$HOME/Library/Caches" "$HOME/Library/Developer" /private/tmp
      getconf DARWIN_USER_TEMP_DIR | sed 's,/$,,'
    else
      printf '%s\n' /tmp /var/tmp
      [ "$WINDOWS" = 0 ] || printf '%s\n' /mnt/c/Users/*/AppData/Local/Temp /mnt/c/Users/*/AppData/Local/wsl /mnt/c/Users/*/AppData/Local/Docker
    fi
  } | sort -u | while IFS= read -r d; do
    [ -d "$d" ] || continue
    [ "$(uname)" = Darwin ] || [ "$(stat -f -c %T "$d" 2> /dev/null)" != tmpfs ] || continue
    printf '%s\n' "$d"
  done
}

# measure <time> <file>: the folders side by side: the time, then for each folder "root <tab> 0 <tab> ?" (it was asked for) and
# "root <tab> KB <tab> path" for each subfolder. A root's own line comes last from du, so a root without one was not finished in time;
# the subfolders that were printed are whole.
#
# On macOS du counts a file-system copy (an APFS clone) in full although it takes no space: Chrome's code_sign_clone alone shows 199 GB
# that are not used. So these sizes are NEVER added up or shown as used space. Only the growth of one folder against its own earlier size
# is used, and even that may be a copy; how much is really free always comes from df.
measure() {
  local d i=0
  rm -f "$WORK"/du.*
  while IFS= read -r d; do
    i=$((i + 1))
    {
      printf '%s\t0\t?\n' "$d"
      bounded "$DU_SECONDS" nice du -xk -d 1 "$d" 2> /dev/null |
        awk -v r="$d" '{ kb = $1; sub(/^[0-9]+[ \t]+/, ""); printf "%s\t%d\t%s\n", r, kb, $0 }'
    } > "$WORK/du.$i" &
  done < <(folders)
  wait
  { echo "$1"; cat "$WORK"/du.* 2> /dev/null; } > "$2"
}

# grown <old> <new> <drive> <seconds between>: the three folders that grew most, or why there is nothing to name. Linux's folders count
# for the Windows drive too (they grow the one file there), Windows' folders not for Linux's own disk.
grown() {
  local list slow
  [ -s "$1" ] || { echo "which folders grew can be said from the next look on"; return; }
  list="$(awk -F '\t' -v drive="$3" -v home="$HOME" '
    FNR == 1 { file++; next }
    drive == "/" && $1 ~ /^\/mnt\/c\// { next }
    $3 == "?" { next }
    $1 == $3 { if (file == 1) { whole[$1] = 1; old[$1] = $2 } else now[$1] = $2; next }
    file == 1 { was[$3] = $2; oldsub[$1] += $2; next }
    { sub_[$1] += $2; if ($3 in was) add($3, $2 - was[$3]); else if ($1 in whole) add($3, $2) }
    function add(name, kb) { # less than 0.1 GB is not worth a word
      if (index(name, home "/") == 1) name = "~" substr(name, length(home) + 1)
      if (kb >= 104858) printf "%d\t%s +%.1f GB\n", kb, name, kb / 1048576
    }
    END { for (r in now) if (r in old) add(r " (its own files)", (now[r] - sub_[r]) - (old[r] - oldsub[r])) }' "$1" "$2" |
    sort -rn | head -n 3 | cut -f 2- | awk '{ printf "%s%s", (NR > 1 ? ", " : ""), $0 }')"
  slow="$(awk -F '\t' -v drive="$3" 'NR == 1 || (drive == "/" && $1 ~ /^\/mnt\/c\//) { next } $3 == "?" { asked[$1] = 1 } $1 == $3 { done[$1] = 1 }
    END { for (r in asked) if (!(r in done)) { printf "%s%s", (n++ ? ", " : ""), r } }' "$2")"
  if [ -n "$list" ]; then list="grew most in the last $(span "$4"): $list"; else list="none of the measured folders grew in the last $(span "$4")"; fi
  echo "$list${slow:+ (too slow to measure in full: $slow)}"
}

look() {
  local now d gb mem line="" bad="" code=0 short="" fell="" was i then_=0 since old
  now="$(date +%s)"
  local gbs=()
  for d in "${DRIVES[@]}"; do
    gb="$(free_gb "$d")"
    [ -n "$gb" ] || bad="${bad:+$bad and }the free space on $d"
    gbs+=("$gb")
    line="${line:+$line }$d=${gb:-?}"
  done
  mem="$(memory_gb)"
  [ -n "$mem" ] || bad="${bad:+$bad and }the available memory"

  # A fast fall: the most this drive had in the last 10 minutes (and one more, for a timer that is a little late) against now.
  since="$(utc $((now - FALL_SECONDS - 60)))"
  i=0
  for d in "${DRIVES[@]}"; do
    gb="${gbs[$i]}"
    i=$((i + 1))
    [ -n "$gb" ] || continue
    if less "$gb" "$DISK_MIN"; then short="$short $d=$gb"; continue; fi
    [ -f "$FILE" ] || continue
    was="$(awk -F '\t' -v s="$since" -v d="$d" -v g="$gb" -v fall="$FALL_GB" '
      $1 >= s {
        n = split($2, p, " ")
        for (k = 1; k <= n; k++) if (index(p[k], d "=") == 1) { v = substr(p[k], length(d) + 2) + 0; if (v > m) m = v }
      }
      END { if (m - g > fall) printf "%.1f", m - g }' "$FILE")"
    [ -z "$was" ] || fell="$fell $d=$gb=$was"
  done

  printf '%s\t%s\t%s\n' "$(utc "$now")" "$line" "${mem:-?}" >> "$FILE" || die "cannot write $FILE" 1
  # Older than 7 days goes, once an hour at most: a new first line makes the whole file travel to the other machines again. The folder
  # sync leaves names that start with ".syncthing." alone.
  if [ "$(head -n 1 "$FILE" | cut -f 1)" \< "$(utc $((now - KEEP - 3600)))" ]; then
    awk -F '\t' -v s="$(utc $((now - KEEP)))" '$1 >= s' "$FILE" > "$OUT/.syncthing.$MACHINE.tmp" && mv "$OUT/.syncthing.$MACHINE.tmp" "$FILE"
  fi

  old="$SIZES"
  then_="$(head -n 1 "$old" 2> /dev/null)"
  printf '%s' "$then_" | grep -Eqx '[0-9]+' || then_=0
  if [ -n "$short$fell" ] || [ $((now - then_)) -ge "$MEASURE_EVERY" ]; then
    measure "$now" "$WORK/sizes"
    for d in $short; do
      echo "$MACHINE is short of disk space: ${d#*=} GB left on ${d%%=*} (the limit is $DISK_MIN); $(grown "$old" "$WORK/sizes" "${d%%=*}" $((now - then_)))."
      code=10
    done
    for d in $fell; do
      gb="${d#*=}"
      echo "$MACHINE is losing disk space fast: ${gb#*=} GB less on ${d%%=*} within 10 minutes, ${gb%=*} GB left; $(grown "$old" "$WORK/sizes" "${d%%=*}" $((now - then_)))."
      [ "$code" -ne 0 ] || code=13
    done
    # While a drive stays short every look measures: the saved sizes stay for MEASURE_EVERY, or slow growth would never show.
    [ $((now - then_)) -lt "$MEASURE_EVERY" ] || cp "$WORK/sizes" "$SIZES"
  fi
  if [ -n "$mem" ] && less "$mem" "$MEM_MIN"; then
    echo "$MACHINE is short of memory: $mem GB left (the limit is $MEM_MIN); the biggest users are $(top_memory)."
    if [ "$code" -eq 10 ]; then code=12; else code=11; fi
  fi
  if [ -n "$bad" ]; then
    echo "room-watch: $MACHINE could not read $bad" >&2
    [ "$code" -ne 0 ] || code=1
  fi
  [ "$code" -ne 0 ] || [ "$MODE" = loop ] || echo "$MACHINE has enough room: free GB $line, memory $mem GB."
  return "$code"
}

if [ "$MODE" = once ]; then look; exit $?; fi
while :; do
  look || exit $?
  sleep "$EVERY"
done
