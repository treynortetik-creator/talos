#!/usr/bin/env bash
# test-watcher.sh -- scripts/watcher.py (quiet check-ins) and scripts/watcher-adapters/macos-calendar.sh.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'rm -rf "$SB"' EXIT
export HOME="$SB/home"; mkdir -p "$HOME"
talos_test_sandbox "$SB"
export XDG_CONFIG_HOME="$HOME/.config" XDG_STATE_HOME="$HOME/.local/state"
unset TALOS_NOTIFY_CMD TALOS_WATCHER_CONFIG CHRONOS_CONFIG
export CHRONOS_CONFIG="$SB/no-such-chronos.json"
AGENT="$SB/agent"; mkdir -p "$AGENT/scripts" "$AGENT/hooks" "$AGENT/memory" "$XDG_CONFIG_HOME/talos"
cp "$KIT/scripts/watcher.py" "$AGENT/scripts/"; cp "$KIT/hooks/_talos_common.py" "$AGENT/hooks/"
W="$AGENT/scripts/watcher.py"
CFG="$XDG_CONFIG_HOME/talos/watcher.json"
export TALOS_WATCHER_NOW="2026-10-28T16:00:00+00:00"            # a Wednesday
LOG="$SB/notify.log"; : > "$LOG"
cat > "$SB/notify.sh" <<FAKE
#!/bin/bash
printf '%s\n' "\$1" >> "$LOG"
FAKE
chmod +x "$SB/notify.sh"; export TALOS_NOTIFY_CMD="'$SB/notify.sh'"   # watcher.py shlex-splits it: quote the path

ICS="$SB/cal.ics"
mkics(){ # events on stdin as lines "UID|SUMMARY|DTSTART-with-params|extra" ; extra lines separated by ';;'
  { printf 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'
    while IFS='|' read -r uid sum dts extra; do
      [ -z "$uid" ] && continue
      printf 'BEGIN:VEVENT\r\nUID:%s\r\nSUMMARY:%s\r\n%s\r\n' "$uid" "$sum" "$dts"
      [ -n "$extra" ] && printf '%s\r\n' "${extra//;;/$'\r\n'}"
      printf 'END:VEVENT\r\n'
    done
    printf 'END:VCALENDAR\r\n'; } > "$ICS"
}
cfg_ics(){ printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"ics","path":"%s"}}\n' "$ICS" > "$CFG"; }
run(){ python3 "$W" "$@"; }
nlines(){ wc -l < "$LOG" | tr -d ' '; }
seenfile(){ find "$XDG_STATE_HOME" -name watcher-seen.json 2>/dev/null | head -1; }
reset(){ : > "$LOG"; rm -rf "$XDG_STATE_HOME"; }
# ---------------------------------------------------------------- 2. ICS parsing (unit level)
cat > "$SB/unit.py" <<PY
import importlib.util, datetime as dt, sys
sp = importlib.util.spec_from_file_location("watcher", "$W"); w = importlib.util.module_from_spec(sp); sp.loader.exec_module(w)
UTC = dt.timezone.utc
def ics(*vevents): return "BEGIN:VCALENDAR\r\n" + "".join("BEGIN:VEVENT\r\n" + v.replace("\n", "\r\n") + "\r\nEND:VEVENT\r\n" for v in vevents) + "END:VCALENDAR\r\n"
lo, hi = dt.datetime(2026, 1, 1, tzinfo=UTC), dt.datetime(2027, 1, 1, tzinfo=UTC)
def starts(text, lo=lo, hi=hi): return [e["start"].strftime("%m-%d %H:%M") for e in sorted(w.expand_ics(text, w.ZoneInfo("UTC"), lo, hi), key=lambda e: e["start"])]
def check(name, got, want):
    assert got == want, (name, got, want)
t = ics("UID:a\nSUMMARY:Weekly\nDTSTART;TZID=America/New_York:20261026T100000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4")
check("weekly BYDAY + TZID across the DST change", starts(t), ["10-26 14:00", "10-28 14:00", "11-02 15:00", "11-04 15:00"])
t = ics("UID:b\nSUMMARY:Every other day\nDTSTART:20261028T090000Z\nRRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261102T000000Z")
check("daily INTERVAL=2 with UNTIL", starts(t), ["10-28 09:00", "10-30 09:00", "11-01 09:00"])
t = ics("UID:c\nSUMMARY:Month end\nDTSTART:20260131T120000Z\nRRULE:FREQ=MONTHLY;COUNT=4")
check("monthly skips months without the day, COUNT counts valid ones", starts(t), ["01-31 12:00", "03-31 12:00", "05-31 12:00", "07-31 12:00"])
t = ics("UID:d\nSUMMARY:Holiday\nDTSTART;VALUE=DATE:20261029")
evs = w.expand_ics(t, w.ZoneInfo("UTC"), lo, hi)
check("all-day event", [(e["all_day"], e["start"].strftime("%m-%d %H:%M")) for e in evs], [(True, "10-29 00:00")])
t = ics("UID:e\nSUMMARY:Floating\nDTSTART:20261028T100000")
check("floating time uses the configured zone", starts(t), ["10-28 10:00"])
t = ics("UID:f\nSUMMARY:Series\nDTSTART:20261026T090000Z\nRRULE:FREQ=DAILY;COUNT=4\nEXDATE:20261027T090000Z",
        "UID:f\nSUMMARY:Series (moved)\nRECURRENCE-ID:20261028T090000Z\nDTSTART:20261028T150000Z",
        "UID:g\nSUMMARY:Dropped\nDTSTART:20261028T090000Z\nSTATUS:CANCELLED")
check("EXDATE, RECURRENCE-ID override and CANCELLED", starts(t), ["10-26 09:00", "10-28 15:00", "10-29 09:00"])
t = ics("UID:h\nSUMMARY:Ordinal\nDTSTART:20261028T090000Z\nRRULE:FREQ=MONTHLY;BYDAY=1MO")
check("unsupported ordinal BYDAY yields only the first occurrence", starts(t), ["10-28 09:00"])
t = ics("UID:i\nSUMMARY:Folded long\nDTSTART:20261028T090000Z\nDESCRIPTION:x")
t = t.replace("SUMMARY:Folded long", "SUMMARY:Folded\r\n  long")
check("line folding", [e["title"] for e in w.expand_ics(t, w.ZoneInfo("UTC"), lo, hi)], ["Folded long"])
t = ics("UID:m\nSUMMARY:Last day\nDTSTART:20261029T090000Z\nRRULE:FREQ=MONTHLY;BYMONTHDAY=-1")
check("a BYMONTHDAY the reader cannot expand keeps the first occurrence (it does not vanish)", starts(t), ["10-29 09:00"])
# a nested component (an alarm) has its own UID, SUMMARY and so on: none of them are the event's (#2197)
def named(text): return [(e["key"].split("|")[0], e["title"], e["start"].strftime("%m-%d %H:%M")) for e in w.expand_ics(text, w.ZoneInfo("UTC"), lo, hi)]
mail = "BEGIN:VALARM\nUID:alarm-1\nACTION:EMAIL\nSUMMARY:Alarm notification\nSTATUS:CANCELLED\nDTSTART:20260101T000000Z\nTRIGGER:-PT30M\nEND:VALARM"
t = ics("UID:n\nDTSTART:20261028T100000Z\nSUMMARY:Board call\n" + mail)
check("an email alarm's title, id, status and time are not the event's", named(t), [("n", "Board call", "10-28 10:00")])
t = ics("UID:n\nBEGIN:VALARM\nTRIGGER:-PT30M\nDTSTART:20261028T100000Z\nSUMMARY:Board call", "UID:o\nDTSTART:20261029T100000Z\nSUMMARY:Next\n" + mail)
check("an alarm that is never closed does not lose its event or the next one", named(t), [("n", "Board call", "10-28 10:00"), ("o", "Next", "10-29 10:00")])
def alarmed(extra, start, uid): return "UID:p\n%sDTSTART:%s\nSUMMARY:Standup\nBEGIN:VALARM\nX-WR-ALARMUID:%s\nUID:%s\nTRIGGER:-PT15M\nDESCRIPTION:Reminder\nACTION:DISPLAY\nEND:VALARM" % (extra, start, uid, uid)
t = ics(alarmed("RRULE:FREQ=DAILY;COUNT=2\n", "20261028T100000Z", "AAA"), alarmed("RECURRENCE-ID:20261029T100000Z\n", "20261029T160000Z", "BBB"))
check("a moved occurrence is matched to its series when each alarm has its own UID", starts(t), ["10-28 10:00", "10-29 16:00"])
PY
python3 "$SB/unit.py" && ok "calendar recurrence, time zones and alarms" || no "calendar parsing"
# ---------------------------------------------------------------- 3. hits, message shape, dedup
reset; cfg_ics
mkics <<'E'
s1|Standup with Dana Ruiz|DTSTART:20261028T170000Z
a1|Acme *sync* _review_|DTSTART;TZID=America/New_York:20261028T140000
far|Planning later|DTSTART:20261105T170000Z
E
out=$(run --dry-run --job mid 2>/dev/null)
<<<"$out" grep -q "17:00 Standup" && <<<"$out" grep -q "Acme sync review" && ok "soon events listed (TZID event converted, markdown stripped)" || no "soon content" "$out"
<<<"$out" grep -Eq '[*_`]' && no "message contains chat-hostile characters" "$out" || ok "message is plain text (no * _ \`)"
<<<"$out" grep -q "Planning later" && no "an event 8 days out was reported" || ok "an event outside every window is not reported"
reset
out=$(run --job am 2>&1); rc=$?
{ [ $rc -eq 0 ] && [ -z "$out" ] && [ "$(nlines)" = 1 ]; } && ok "a real run sends exactly ONE message and prints nothing" || no "real run" "rc=$rc out=$out lines=$(nlines)"
[ -n "$(seenfile)" ] && ok "seen-state lives under the XDG state dir" || no "no seen-state"
out=$(run --job pm 2>&1); rc=$?
{ [ $rc -eq 0 ] && [ -z "$out" ] && [ "$(nlines)" = 1 ]; } && ok "the same events are not announced twice" || no "dedup" "lines=$(nlines)"

reset; cfg_ics
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
y|Vendor call|DTSTART:20261029T040000Z
k|Keep as is|DTSTART:20261029T060000Z
E
run >/dev/null 2>&1; n1=$(nlines)
[ "$n1" = 0 ] && ok "first run only records a baseline (no change alerts)" || no "baseline alerted" "lines=$n1"
mkics <<'E'
x|Budget review|DTSTART:20261029T030000Z
k|Keep as is|DTSTART:20261029T060000Z
z|Brand new thing|DTSTART:20261029T050000Z
E
cp "$(seenfile)" "$SB/seen.before"
out=$(run --dry-run 2>/dev/null)
cmp -s "$SB/seen.before" "$(seenfile)" && ok "--dry-run leaves the seen-state byte-identical" || no "dry-run touched the seen-state"
<<<"$out" grep -q "Moved: Budget review" && <<<"$out" grep -q "Canceled: Vendor call" && <<<"$out" grep -q "New: Brand new thing" \
  && ok "dry-run shows the moved, cancelled and new event" || no "change detection (dry-run)" "$out"
run >/dev/null 2>&1
{ [ "$(nlines)" = 1 ] && grep -q "Moved" "$LOG" && grep -q "Canceled" "$LOG" && grep -q "New" "$LOG"; } && ok "the real run sends ONE message with moved + cancelled + new" || no "change detection (real)" "$(cat "$LOG")"
run >/dev/null 2>&1; [ "$(nlines)" = 1 ] && ok "a third run with no further change stays silent" || no "changes repeated" "lines=$(nlines)"

# ---------------------------------------------------------------- 6. deadlines from STATE.md
reset
printf '{"timezone":"UTC","calendar":{"type":"none"}}\n' > "$CFG"
cat > "$AGENT/memory/STATE.md" <<'S'
# STATE
## FUSES
| Renew example domain | 2026-10-29 | open |
| Old thing, shipped | 2026-10-29 | done |
| Far away item | 2026-11-20 | open |
## HARD DATES
- Dentist for the dog 2026-10-30
## RECENTLY CLOSED
| Closed thing | 2026-10-29 |
S
out=$(run --dry-run --job eve 2>/dev/null)
<<<"$out" grep -q "Renew example domain" && <<<"$out" grep -q "Dentist" && ok "STATE.md rows dated inside 48 h are reported" || no "deadline hits" "$out"
<<<"$out" grep -Eq "shipped|Far away|Closed thing" && no "a done row, a far row or a RECENTLY CLOSED row was reported" "$out" || ok "done rows, far dates and RECENTLY CLOSED are ignored"
run >/dev/null 2>&1; run >/dev/null 2>&1
[ "$(nlines)" = 1 ] && ok "a deadline is announced once" || no "deadline repeated" "lines=$(nlines)"
rm -f "$AGENT/memory/STATE.md"
# ---------------------------------------------------------------- 8. notify failure keeps state so the next run retries
reset; cfg_ics
mkics <<'E'
s1|Standup|DTSTART:20261028T170000Z
E
printf '#!/bin/bash\nexit 7\n' > "$SB/failnotify.sh"; chmod +x "$SB/failnotify.sh"
out=$(TALOS_NOTIFY_CMD="'$SB/failnotify.sh'" run 2>&1); rc=$?
{ [ $rc -eq 1 ] && <<<"$out" grep -q "notify command exited 7" && [ -z "$(seenfile)" ]; } && ok "notify failure: exit 1, one stderr line, nothing marked as sent" || no "notify failure" "rc=$rc $out"
run >/dev/null 2>&1; [ "$(nlines)" = 1 ] && ok "...and the next run delivers it" || no "no retry" "lines=$(nlines)"

# ---------------------------------------------------------------- 12. a bad answer from the calendar is a failed read, not an empty calendar
reset; cfg_ics
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
y|Vendor call|DTSTART:20261029T040000Z
k|Keep as is|DTSTART:20261029T060000Z
E
run >/dev/null 2>&1
printf '<!DOCTYPE html><html><body><h1>Sign in to continue</h1></body></html>
' > "$ICS"
run >/dev/null 2>&1
grep -q "Canceled" "$LOG" && no "a login page was read as an empty calendar: every meeting reported cancelled" "$(cat "$LOG")" || ok "an HTML answer does not cancel every meeting"
grep -q "Calendar source problem" "$LOG" && ok "...it is reported as a calendar source problem" || no "html answer not reported" "$(cat "$LOG")"
n=$(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1])).get("events",{})))' "$(seenfile)")
[ "$n" = 3 ] && ok "...and the remembered events are left as they were" || no "snapshot replaced by the bad answer" "events=$n"
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
y|Vendor call|DTSTART:20261029T040000Z
k|Keep as is|DTSTART:20261029T060000Z
E
run >/dev/null 2>&1; [ "$(nlines)" = 1 ] && ok "when the real calendar is back nothing is reported as new or moved" || no "false changes after recovery" "$(cat "$LOG")"
# ---------------------------------------------------------------- 13. changes the message left out come up on the next run
later(){ TALOS_WATCHER_NOW="2026-10-28T16:30:00+00:00" python3 "$W" "$@"; }
count(){ grep -o "$1" "$LOG" | wc -l | tr -d ' '; }
reset; printf '{"timezone":"UTC","calendar":{"type":"ics","path":"%s"}}\n' "$ICS" > "$CFG"
mkics <<'E'
m1|Design sync with Acme folks one|DTSTART:20261029T020000Z
m2|Design sync with Acme folks two|DTSTART:20261029T020000Z
m3|Design sync with Acme folks three|DTSTART:20261029T020000Z
E
run >/dev/null 2>&1
mkics <<'E'
m1|Design sync with Acme folks one|DTSTART:20261029T030000Z
m2|Design sync with Acme folks two|DTSTART:20261029T030000Z
m3|Design sync with Acme folks three|DTSTART:20261029T030000Z
s1|Quarterly planning review with the vendor team one|DTSTART:20261028T170000Z
s2|Quarterly planning review with the vendor team two|DTSTART:20261028T171000Z
s3|Quarterly planning review with the vendor team three|DTSTART:20261028T172000Z
E
cat > "$AGENT/memory/STATE.md" <<'S'
## FUSES
| Domain renewal alpha | 2026-10-29 | open |
| Domain renewal bravo | 2026-10-29 | open |
| Domain renewal charlie | 2026-10-29 | open |
S
run >/dev/null 2>&1; m1=$(count 'Moved:')
later >/dev/null 2>&1; m2=$(count 'Moved:')
{ [ "$m1" -ge 1 ] && [ "$m1" -lt 3 ] && [ "$m2" = 3 ]; } && ok "3 moved + 3 soon + 3 deadlines: the moves the 60-word cut left out come up on the next run (3 in all)" || no "moves lost to the cut: $m1 in run 1, $m2 in all" "$(cat "$LOG")"
rm -f "$AGENT/memory/STATE.md"

out="$(python3 -I "$KIT/scripts/tests/test_watcher_zone_change.py" 2>&1)" && ok "a time zone change moves, adds and cancels nothing (unit tests)" || no "time zone change tests failed" "$(tail -8 <<<"$out")"
echo "watcher: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
