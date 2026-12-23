#!/usr/bin/env bash
# test-watcher.sh -- scripts/watcher.py (quiet check-ins) and scripts/watcher-adapters/macos-calendar.sh.
#
# Runs a COPY of watcher.py inside a throwaway "agent" folder with a throwaway HOME and XDG dirs, a pinned clock
# (TALOS_WATCHER_NOW) and a fake notify command that only appends to a log. No network, no real Calendar, no real
# ~/.config or ~/.local, no Claude. All people, companies and addresses below are made up.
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

# ---------------------------------------------------------------- 1. unconfigured = silent
rm -f "$CFG"; reset
out=$(run 2>&1); rc=$?
{ [ $rc -eq 0 ] && [ -z "$out" ] && [ "$(nlines)" = 0 ] && [ -z "$(seenfile)" ]; } && ok "unconfigured: silent, exit 0, nothing sent, no state written" || no "unconfigured run" "rc=$rc out=$out"
out=$(run --explain 2>&1)
<<<"$out" grep -q "no sources configured" && ok "--explain says 'no sources configured' with no config" || no "--explain unconfigured" "$out"
mkdir -p "$AGENT/memory"; printf '## FUSES\n| 2026-10-29 | Renew example domain |\n' > "$AGENT/memory/STATE.md"
out=$(run 2>&1); rc=$?
{ [ $rc -eq 0 ] && [ -z "$out" ] && [ "$(nlines)" = 0 ]; } && ok "a STATE.md alone (no config file) does not switch the check on" || no "STATE.md without config" "$out"
rm -f "$AGENT/memory/STATE.md"

# ---------------------------------------------------------------- 2. ICS parsing (unit level)
cat > "$SB/unit.py" <<PY
import importlib.util, datetime as dt, sys
sp = importlib.util.spec_from_file_location("watcher", "$W"); w = importlib.util.module_from_spec(sp); sp.loader.exec_module(w)
UTC = dt.timezone.utc
def ics(*vevents): return "BEGIN:VCALENDAR\r\n" + "".join("BEGIN:VEVENT\r\n" + v.replace("\n", "\r\n") + "\r\nEND:VEVENT\r\n" for v in vevents) + "END:VCALENDAR\r\n"
lo, hi = dt.datetime(2026, 1, 1, tzinfo=UTC), dt.datetime(2027, 1, 1, tzinfo=UTC)
def starts(text, lo=lo, hi=hi): return [e["start"].strftime("%m-%d %H:%M") for e in sorted(w.expand_ics(text, w.ZoneInfo("UTC"), lo, hi), key=lambda e: e["start"])]
res = []
def check(name, got, want): res.append((name, got == want, got, want))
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
check("...and says so", any("ordinal" in x for x in w.WARNINGS), True)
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
t = ics(mail + "\n" + mail + "\nUID:n\nDTSTART:20261028T100000Z\nSUMMARY:Board call")
check("...nor when alarms come before the event's own lines", named(t), [("n", "Board call", "10-28 10:00")])
t = ics("UID:n\nDTSTART:20261028T100000Z\n" + mail)
check("an event without a title does not borrow its alarm's", named(t), [("n", "(no title)", "10-28 10:00")])
t = ics("UID:n\nBEGIN:X-BOX\n" + mail + "\nSUMMARY:Box\nEND:X-BOX\nDTSTART:20261028T100000Z\nSUMMARY:Board call")
check("a component inside a nested component is left out too", named(t), [("n", "Board call", "10-28 10:00")])
t = ics("UID:n\nBEGIN:X-BOX\nBEGIN:X-BOX\nSUMMARY:Inner\nEND:X-BOX\nUID:box\nSUMMARY:Outer\nEND:X-BOX\nDTSTART:20261028T100000Z")
check("...also when both have the same name", named(t), [("n", "(no title)", "10-28 10:00")])
t = ics("UID:n\nBEGIN:VALARM\nTRIGGER:-PT30M\nDTSTART:20261028T100000Z\nSUMMARY:Board call", "UID:o\nDTSTART:20261029T100000Z\nSUMMARY:Next\n" + mail)
check("an alarm that is never closed does not lose its event or the next one", named(t), [("n", "Board call", "10-28 10:00"), ("o", "Next", "10-29 10:00")])
def alarmed(extra, start, uid): return "UID:p\n%sDTSTART:%s\nSUMMARY:Standup\nBEGIN:VALARM\nX-WR-ALARMUID:%s\nUID:%s\nTRIGGER:-PT15M\nDESCRIPTION:Reminder\nACTION:DISPLAY\nEND:VALARM" % (extra, start, uid, uid)
t = ics(alarmed("RRULE:FREQ=DAILY;COUNT=2\n", "20261028T100000Z", "AAA"), alarmed("RECURRENCE-ID:20261029T100000Z\n", "20261029T160000Z", "BBB"))
check("a moved occurrence is matched to its series when each alarm has its own UID", starts(t), ["10-28 10:00", "10-29 16:00"])
bad = 0
for name, okk, got, want in res:
    print(("OK   " if okk else "FAIL ") + name + ("" if okk else "  got %r want %r" % (got, want)))
PY
python3 "$SB/unit.py" 2>&1 | while IFS= read -r line; do
  case "$line" in OK*) echo "ok   ${line#OK   }";; FAIL*) echo "FAIL ${line#FAIL }";; *) echo "     $line";; esac
done > "$SB/unit.out"
while IFS= read -r line; do
  case "$line" in "ok   "*) ok "ics: ${line#ok   }";; "FAIL "*) no "ics: ${line#FAIL }";; *) [ -n "${line// /}" ] && no "unit helper output" "$line";; esac
done < "$SB/unit.out"
[ "$(grep -c '^ok' "$SB/unit.out")" -ge 10 ] || no "fewer unit checks passed than expected"

# ---------------------------------------------------------------- 3. hits, message shape, dedup
reset; cfg_ics
mkics <<'E'
s1|Standup with Dana Ruiz|DTSTART:20261028T170000Z
a1|Acme *sync* _review_|DTSTART;TZID=America/New_York:20261028T140000
far|Planning later|DTSTART:20261105T170000Z
E
out=$(run --dry-run --job mid 2>/dev/null)
words=$(printf '%s' "$out" | wc -w | tr -d ' ')
{ [ -n "$out" ] && [ "$(nlines)" = 0 ] && [ -z "$(seenfile)" ]; } && ok "--dry-run prints the message, sends nothing, writes no state" || no "dry-run" "out=$out"
[ "$words" -le 60 ] && ok "message is $words words (<= 60)" || no "message too long: $words words"
<<<"$out" grep -q "Talos mid check-in" && ok "--job labels the message" || no "job label" "$out"
<<<"$out" grep -q "17:00 Standup" && <<<"$out" grep -q "Acme sync review" && ok "soon events listed (TZID event converted, markdown stripped)" || no "soon content" "$out"
<<<"$out" grep -Eq '[*_`]' && no "message contains chat-hostile characters" "$out" || ok "message is plain text (no * _ \`)"
<<<"$out" grep -q "Planning later" && no "an event 8 days out was reported" || ok "an event outside every window is not reported"
reset
out=$(run --job am 2>&1); rc=$?
{ [ $rc -eq 0 ] && [ -z "$out" ] && [ "$(nlines)" = 1 ]; } && ok "a real run sends exactly ONE message and prints nothing" || no "real run" "rc=$rc out=$out lines=$(nlines)"
[ -n "$(seenfile)" ] && ok "seen-state lives under the XDG state dir" || no "no seen-state"
out=$(run --job pm 2>&1); rc=$?
{ [ $rc -eq 0 ] && [ -z "$out" ] && [ "$(nlines)" = 1 ]; } && ok "the same events are not announced twice" || no "dedup" "lines=$(nlines)"

# ---------------------------------------------------------------- 4. silence when nothing crosses the bar
reset
mkics <<'E'
far|Planning later|DTSTART:20261105T170000Z
later|Tomorrow afternoon|DTSTART:20261029T200000Z
E
out=$(run 2>&1); rc=$?
{ [ $rc -eq 0 ] && [ -z "$out" ] && [ "$(nlines)" = 0 ]; } && ok "nothing crosses a bar: no output, nothing sent, exit 0" || no "silence" "rc=$rc out=$out"
cat > "$CFG" <<J
{"timezone":"UTC","deadlines":false,"soon_minutes":600,"calendar":{"type":"ics","path":"$ICS"}}
J
mkics <<'E'
x|Window test|DTSTART:20261028T230000Z
E
reset; run >/dev/null 2>&1; [ "$(nlines)" = 1 ] && ok "soon_minutes=600 reports an event 7 h away" || no "soon_minutes ignored" "lines=$(nlines)"

# ---------------------------------------------------------------- 5. change detection across two runs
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
<<<"$out" grep -q "Moved: Budget review" && <<<"$out" grep -q "Cancelled: Vendor call" && <<<"$out" grep -q "New: Brand new thing" \
  && ok "dry-run shows the moved, cancelled and new event" || no "change detection (dry-run)" "$out"
run >/dev/null 2>&1
{ [ "$(nlines)" = 1 ] && grep -q "Moved" "$LOG" && grep -q "Cancelled" "$LOG" && grep -q "New" "$LOG"; } && ok "the real run sends ONE message with moved + cancelled + new" || no "change detection (real)" "$(cat "$LOG")"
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

# ---------------------------------------------------------------- 7. command adapters
reset
cat > "$SB/good.sh" <<'A'
#!/bin/bash
echo '[{"title":"Adapter event","start":"2026-10-28T17:30:00+00:00"},{"title":"Day off","start":"2026-10-30","all_day":true}]'
A
printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"command","command":"bash '"'"'%s'"'"'"}}\n' "$SB/good.sh" > "$CFG"
out=$(run --dry-run 2>/dev/null)
<<<"$out" grep -q "17:30 Adapter event" && ok "command adapter: JSON events are read" || no "json adapter" "$out"
cat > "$SB/bad.sh" <<'A'
#!/bin/bash
echo "calendar access was denied" >&2
exit 3
A
printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"command","command":"bash '"'"'%s'"'"'"}}\n' "$SB/bad.sh" > "$CFG"
reset
out=$(run --job am 2>"$SB/err.txt"); rc=$?
{ [ "$(nlines)" = 1 ] && grep -q "Calendar source problem" "$LOG" && grep -q "denied" "$LOG"; } && ok "command failure: reported once in the message" || no "failure not reported" "$(cat "$LOG") rc=$rc"
grep -q "calendar command failed" "$SB/err.txt" && ok "...and as one stderr line" || no "no stderr line" "$(cat "$SB/err.txt")"
run --job mid >/dev/null 2>&1; [ "$(nlines)" = 1 ] && ok "the same failure is not repeated on the next run" || no "failure repeated" "lines=$(nlines)"
printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"command","command":"/nonexistent/adapter --x"}}\n' > "$CFG"
reset; out=$(run 2>&1); rc=$?
<<<"$out" grep -q Traceback && no "traceback on a missing command" "$out" || ok "a missing command never produces a traceback"
printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"ics","path":"%s/missing.ics"}}\n' "$SB" > "$CFG"
reset; out=$(run 2>&1)
<<<"$out" grep -q Traceback && no "traceback on a missing ics" "$out" || ok "a missing ICS file never produces a traceback"
printf '{not json' > "$CFG"; out=$(run 2>&1); rc=$?
{ [ $rc -ne 0 ] && ! <<<"$out" grep -q Traceback; } && ok "a broken config is one stderr line, not a traceback" || no "broken config" "rc=$rc $out"

# ---------------------------------------------------------------- 8. notify failure keeps state so the next run retries
reset; cfg_ics
mkics <<'E'
s1|Standup|DTSTART:20261028T170000Z
E
printf '#!/bin/bash\nexit 7\n' > "$SB/failnotify.sh"; chmod +x "$SB/failnotify.sh"
out=$(TALOS_NOTIFY_CMD="'$SB/failnotify.sh'" run 2>&1); rc=$?
{ [ $rc -eq 1 ] && <<<"$out" grep -q "notify command exited 7" && [ -z "$(seenfile)" ]; } && ok "notify failure: exit 1, one stderr line, nothing marked as sent" || no "notify failure" "rc=$rc $out"
run >/dev/null 2>&1; [ "$(nlines)" = 1 ] && ok "...and the next run delivers it" || no "no retry" "lines=$(nlines)"

# ---------------------------------------------------------------- 9. --explain with a source
out=$(run --explain)
<<<"$out" grep -q "calendar source: ics" && <<<"$out" grep -q "active sources: calendar (ics)" && ok "--explain lists the active calendar source" || no "--explain with ics" "$out"
<<<"$out" grep -q "no sources configured" && no "--explain claims no sources although one is set" || ok "--explain does not say 'no sources configured' when one is"

# ---------------------------------------------------------------- 10. the macOS adapter, with fake back ends
AD="$KIT/scripts/watcher-adapters/macos-calendar.sh"
FB="$SB/fb"; mkdir -p "$FB"
for t in bash date uname cut head printf; do p=$(command -v "$t") && [ -x "$p" ] && ln -sf "$p" "$FB/$t"; done
ln -sf "$(python3 -c 'import sys,os;print(os.path.realpath(sys.executable))')" "$FB/python3"   # not a pyenv shim: a shim needs tr/sed on PATH
out=$(PATH="$FB" "$FB/bash" "$AD" 2>&1); rc=$?
{ [ $rc -ne 0 ] && <<<"$out" grep -q "found neither"; } && ok "adapter: clear message when neither osascript nor icalBuddy exists" || no "adapter without back ends" "rc=$rc $out"
cat > "$FB/icalBuddy" <<'FAKE'
#!/bin/bash
printf '@@Dentist visit\n    2026-10-28 at 17:30 - 18:15\n@@Company holiday\n    2026-10-30\n'
FAKE
chmod +x "$FB/icalBuddy"
out=$(PATH="$FB" "$FB/bash" "$AD" 2>&1); rc=$?
python3 - "$out" <<'PY' && ok "adapter: icalBuddy output becomes JSON (timed and all-day)" || no "icalBuddy parse" "rc=$rc $out"
import datetime, json, sys
d = json.loads(sys.argv[1])
at = datetime.datetime(2026, 10, 28, 17, 30).astimezone().isoformat()          # with this machine's offset
assert d[0] == {"title": "Dentist visit", "start": at, "all_day": False}, d
assert d[1] == {"title": "Company holiday", "start": "2026-10-30", "all_day": True}, d
PY
printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"command","command":"'"'"'%s/bash'"'"' '"'"'%s'"'"'"}}\n' "$FB" "$AD" > "$CFG"
out=$(PATH="$FB:$PATH" run --dry-run 2>/dev/null)
<<<"$out" grep -q "Dentist" && ok "watcher + adapter end to end (fake icalBuddy)" || no "end to end adapter" "$out"
grep -Eq 'osascript|icalBuddy' "$KIT/scripts/watcher-adapters/macos-calendar.sh" && ! grep -Eq 'make new|delete |set summary|tell application "Calendar" to (make|delete)' "$AD" \
  && ok "adapter source has no write verbs" || no "adapter may write"

# ---------------------------------------------------------------- 11. writes only inside the state dir
reset; cfg_ics
mkics <<'E'
s1|Standup|DTSTART:20261028T170000Z
E
before=$( (cd "$SB" && find agent home/.config -type f | sort; find agent home/.config -type f -exec cksum {} + | sort) | cksum)
run --job eve >/dev/null 2>&1
after=$( (cd "$SB" && find agent home/.config -type f | sort; find agent home/.config -type f -exec cksum {} + | sort) | cksum)
[ "$before" = "$after" ] && ok "nothing under the agent folder or the config folder was written" || no "watcher wrote outside the state dir"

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
grep -q "Cancelled" "$LOG" && no "a login page was read as an empty calendar: every meeting reported cancelled" "$(cat "$LOG")" || ok "an HTML answer does not cancel every meeting"
grep -q "Calendar source problem" "$LOG" && ok "...it is reported as a calendar source problem" || no "html answer not reported" "$(cat "$LOG")"
n=$(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1])).get("events",{})))' "$(seenfile)")
[ "$n" = 3 ] && ok "...and the remembered events are left as they were" || no "snapshot replaced by the bad answer" "events=$n"
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
y|Vendor call|DTSTART:20261029T040000Z
k|Keep as is|DTSTART:20261029T060000Z
E
run >/dev/null 2>&1; [ "$(nlines)" = 1 ] && ok "when the real calendar is back nothing is reported as new or moved" || no "false changes after recovery" "$(cat "$LOG")"

reset; cfg_ics
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
y|Vendor call|DTSTART:20261029T040000Z
E
run >/dev/null 2>&1
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
y|Vendor call|DTSTART:not-a-date
E
run >/dev/null 2>&1
grep -q "Cancelled" "$LOG" && no "an event whose start could not be read was reported cancelled" "$(cat "$LOG")" || ok "an event with an unreadable start is not reported cancelled"

reset
printf '{"timezone":"UTC","calendar":{"type":"none"}}
' > "$CFG"
cat > "$AGENT/memory/STATE.md" <<'S'
## FUSES
| Alpha task | 2026-10-29 | open |
| Bravo task | 2026-10-29 | open |
| Charlie task | 2026-10-30 | open |
| Delta task | 2026-10-30 | open |
S
run >/dev/null 2>&1
{ [ "$(nlines)" = 1 ] && ! grep -q Delta "$LOG"; } && ok "four deadlines: the message names three" || no "deadline message" "$(cat "$LOG")"
run >/dev/null 2>&1
grep -q "Delta task" "$LOG" && ok "the fourth deadline, never shown, is announced on the next run" || no "the fourth deadline was marked as announced but never shown" "$(cat "$LOG")"
rm -f "$AGENT/memory/STATE.md"

# a calendar that was cut short is a failed read too
reset; cfg_ics
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
y|Vendor call|DTSTART:20261029T040000Z
k|Keep as is|DTSTART:20261029T060000Z
E
run >/dev/null 2>&1
size=$(wc -c < "$ICS"); head -c $((size / 2)) "$ICS" > "$SB/half.ics"; cp "$SB/half.ics" "$ICS"
run >/dev/null 2>&1
grep -q "Cancelled" "$LOG" && no "a half file was read as a calendar with fewer meetings: the rest reported cancelled" "$(cat "$LOG")" || ok "a calendar cut short (no END:VCALENDAR) does not cancel the meetings that were cut off"
grep -q "Calendar source problem" "$LOG" && ok "...it is reported as a calendar source problem" || no "half file not reported" "$(cat "$LOG")"

# only what the message really names counts as announced, after the 60-word cut too
reset
printf '{"timezone":"UTC","calendar":{"type":"ics","path":"%s"}}
' "$ICS" > "$CFG"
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
run >/dev/null 2>&1
shown=$(grep -oE 'Moved:|New:' "$LOG" | wc -l | tr -d ' ')
marked=$(python3 -c 'import json,sys;print(len([k for k in json.load(open(sys.argv[1])).get("alerted",{}) if k.startswith("chg|")]))' "$(seenfile)")
[ "$shown" = "$marked" ] && ok "the changes marked as announced are the changes in the text after the 60-word cut ($shown)" || no "marked $marked changes as announced but the message names $shown" "$(cat "$LOG")"
n=$(python3 -c 'import json,sys;print(len([k for k in json.load(open(sys.argv[1])).get("alerted",{}) if k.startswith(("soon|","deadline|"))]))' "$(seenfile)")
[ "$n" = 6 ] && ok "...and the three soon events and three deadlines that fit are marked" || no "soon/deadline marks: $n" "$(cat "$LOG")"
rm -f "$AGENT/memory/STATE.md"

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

reset; printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"ics","path":"%s"}}\n' "$ICS" > "$CFG"
mkics <<'E'
a1|Alpha review call|DTSTART:20261029T020000Z
a2|Bravo review call|DTSTART:20261029T030000Z
a3|Charlie review call|DTSTART:20261029T040000Z
a4|Delta review call|DTSTART:20261029T050000Z
a5|Echo review call|DTSTART:20261029T060000Z
E
run >/dev/null 2>&1
mkics <<'E'
E
run >/dev/null 2>&1; c1=$(count 'Cancelled:')
later >/dev/null 2>&1; c2=$(count 'Cancelled:')
{ [ "$c1" = 3 ] && [ "$c2" = 5 ]; } && ok "5 cancellations: three in the first message, the other two on the next run" || no "cancellations lost: $c1 in run 1, $c2 in all" "$(cat "$LOG")"
later >/dev/null 2>&1; [ "$(count 'Cancelled:')" = 5 ] && ok "...and nothing is repeated after that" || no "cancellations repeated" "$(cat "$LOG")"

reset
mkics <<'E'
x|Standing item|DTSTART:20261029T010000Z
E
run >/dev/null 2>&1
mkics <<'E'
x|Standing item|DTSTART:20261029T010000Z
a1|Alpha review call|DTSTART:20261029T020000Z
a2|Bravo review call|DTSTART:20261029T030000Z
a3|Charlie review call|DTSTART:20261029T040000Z
a4|Delta review call|DTSTART:20261029T050000Z
a5|Echo review call|DTSTART:20261029T060000Z
E
run >/dev/null 2>&1; n1=$(count 'New:')
later >/dev/null 2>&1; n2=$(count 'New:')
{ [ "$n1" = 3 ] && [ "$n2" = 5 ]; } && ok "5 new events: three in the first message, the other two on the next run" || no "new events lost: $n1 in run 1, $n2 in all" "$(cat "$LOG")"

# ---------------------------------------------------------------- 14. what the owner reads says what happened first; the technical part is in the log only
cfg_ics; reset
mkics <<'E'
x|Budget review|DTSTART:20261029T020000Z
E
run >/dev/null 2>&1
printf '<!DOCTYPE html><html><body>Sign in</body></html>\n' > "$ICS"
run >/dev/null 2>"$SB/err.txt"
grep -q "The calendar answer was cut off or wasn't a calendar, so nothing was changed." "$LOG" && ok "an answer that is not a calendar: the message says so in plain words" || no "plain wording missing" "$(cat "$LOG")"
grep -q "VCALENDAR" "$LOG" && no "the notification carries the BEGIN/END:VCALENDAR detail" "$(cat "$LOG")" || ok "...without the BEGIN/END:VCALENDAR detail"
grep -q "BEGIN:VCALENDAR" "$SB/err.txt" && ok "...which is in the log line" || no "the log line lost the technical detail" "$(cat "$SB/err.txt")"
reset
cat > "$SB/half.sh" <<'A'
#!/bin/bash
printf 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:a\r\nSUMMARY:Cut\r\n'
A
printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"command","command":"bash '"'"'%s'"'"'"}}\n' "$SB/half.sh" > "$CFG"
run >/dev/null 2>"$SB/err.txt"
grep -q "The calendar command's answer stopped early, so nothing was changed." "$LOG" && ! grep -q "could not be parsed" "$LOG" && ok "a command whose calendar stops early: the plain line, not 'could not be parsed (SourceError)'" || no "command wording" "$(cat "$LOG")"
grep -q "END:VCALENDAR" "$SB/err.txt" && ok "...with the END:VCALENDAR detail in the log line" || no "no detail in the log line" "$(cat "$SB/err.txt")"

# ---------------------------------------------------------------- the Mac changes time zone between two check-ins (#2203)
out="$(python3 -I "$KIT/scripts/tests/test_watcher_zone_change.py" 2>&1)" && ok "a time zone change moves, adds and cancels nothing (unit tests)" || no "time zone change tests failed" "$(tail -8 <<<"$out")"

# ---------------------------------------------------------------- 15. an alarm's own lines are not the event's (#2197)
cfg_ics; reset
mkics <<'E'
e1|Board call|DTSTART:20261028T170000Z|BEGIN:VALARM;;ACTION:EMAIL;;SUMMARY:Alarm notification;;DESCRIPTION:This is an event reminder;;TRIGGER:-PT30M;;END:VALARM
E
out=$(run --dry-run 2>/dev/null)
<<<"$out" grep -q "Board call" && ! <<<"$out" grep -q "Alarm notification" && ok "a check-in names the event, not its email alarm" || no "alarm title in the check-in" "$out"
# A version before the fix saved the alarm's lines as the event's. The first run after the update must not report any of that.
# old_state: the seen-state such a version leaves for the calendar in $ICS. It read an alarm's lines as if they stood in the event
# itself, so a calendar with only the BEGIN/END lines of the alarms taken out gives the same events; and it wrote no digest.
nodigest(){ python3 - "$(seenfile)" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d.pop("events_digest", None); json.dump(d, open(sys.argv[1], "w"))
PY
}
old_state(){ reset; cp "$ICS" "$SB/real.ics"; grep -v ':VALARM' "$SB/real.ics" > "$ICS"; run >/dev/null 2>&1; nodigest; cp "$SB/real.ics" "$ICS"; : > "$LOG"; }
AL='BEGIN:VALARM;;TRIGGER:-PT15M;;ACTION:DISPLAY;;'
quiet_update(){ # name; the calendar on stdin
  mkics; old_state
  grep -q '"title"' "$(seenfile)" || no "$1: the old state is empty, so this proves nothing"
  run >/dev/null 2>&1; run >/dev/null 2>&1
  [ "$(nlines)" = 0 ] && ok "first run after the update, unchanged calendar, silent: $1" || no "false message after the update: $1" "$(cat "$LOG")"
}
quiet_update "a moved occurrence, each alarm with its own UID" <<E
e1|Standup|DTSTART:20261027T190000Z|RRULE:FREQ=DAILY;;${AL}UID:AAA;;END:VALARM
e1|Standup|DTSTART:20261028T210000Z|RECURRENCE-ID:20261028T190000Z;;${AL}UID:BBB;;END:VALARM
E
quiet_update "an alarm with a UID and a SUMMARY" <<E
e1|Board call|DTSTART:20261028T200000Z|${AL}UID:AAA;;SUMMARY:Alarm notification;;END:VALARM
E
quiet_update "an alarm with a SUMMARY only" <<E
e1|Board call|DTSTART:20261028T200000Z|${AL}SUMMARY:Alarm notification;;END:VALARM
E
quiet_update "an alarm with a UID only" <<E
e1|Board call|DTSTART:20261028T200000Z|${AL}UID:AAA;;END:VALARM
E
quiet_update "an alarm that hid its event (STATUS:CANCELLED)" <<E
e0|Other|DTSTART:20261028T220000Z
e1|Board call|DTSTART:20261028T200000Z|${AL}STATUS:CANCELLED;;END:VALARM
E
quiet_update "two events whose alarms share a UID" <<E
e1|Board call|DTSTART:20261028T200000Z|${AL}UID:AAA;;END:VALARM
e2|Lunch|DTSTART:20261028T200000Z|${AL}UID:AAA;;END:VALARM
E
quiet_update "an event already announced as soon by the same title and time" <<E
e1|Board call|DTSTART:20261028T170000Z|${AL}UID:AAA;;END:VALARM
E
grep -q '"soon|e1|' "$(seenfile)" && ok "...and that is remembered under the event's own id" || no "the soon mark was not carried over" "$(cat "$(seenfile)")"
moved_later(){ mkics <<E
e1|Board call|DTSTART:20261028T213000Z|${AL}UID:AAA;;SUMMARY:Alarm notification;;END:VALARM
E
}
mkics <<E
e1|Board call|DTSTART:20261028T200000Z|${AL}UID:AAA;;SUMMARY:Alarm notification;;END:VALARM
E
old_state; run >/dev/null 2>&1; moved_later; run >/dev/null 2>&1
[ "$(cat "$LOG")" = "Talos check-in. Moved: Board call to today 21:30." ] && ok "a real move after that first run is announced" || no "a real move was lost" "$(cat "$LOG")"
# the announced title was the alarm's: the owner has not been told which event it is
mkics <<E
e1|Board call|DTSTART:20261028T170000Z|${AL}UID:AAA;;SUMMARY:Alarm notification;;END:VALARM
E
old_state; run >/dev/null 2>&1
grep -q "17:00 Board call" "$LOG" && ok "a soon event that was announced by its alarm's title is announced by its own" || no "soon event lost" "$(cat "$LOG")"
# going back to the older version for a while: it saves its own events and leaves the digest it does not know
mkics <<E
e1|Board call|DTSTART:20261028T200000Z|${AL}UID:AAA;;SUMMARY:Alarm notification;;END:VALARM
E
old_state; cp "$(seenfile)" "$SB/seen.old"; run >/dev/null 2>&1
python3 - "$(seenfile)" "$SB/seen.old" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); assert d["events_digest"]; d["events"] = json.load(open(sys.argv[2]))["events"]; json.dump(d, open(sys.argv[1], "w"))
PY
run >/dev/null 2>&1
[ "$(nlines)" = 0 ] && ok "the same after a rollback to the older version and a second update" || no "false message after a rollback" "$(cat "$LOG")"
# a failed read on the first run after the update leaves the old events: the run after it must still not compare with them
old_state; : > "$ICS"; run >/dev/null 2>&1; cp "$SB/real.ics" "$ICS"; : > "$LOG"; run >/dev/null 2>&1
[ "$(nlines)" = 0 ] && ok "the same when the first read after the update fails" || no "false message after a failed read" "$(cat "$LOG")"
# a JSON source never had the bug: a change across the update is still announced
reset; printf '{"timezone":"UTC","deadlines":false,"calendar":{"type":"command","command":"cat %s"}}\n' "$SB/ev.json" > "$CFG"
echo '[{"uid":"j1","title":"Dentist","start":"2026-10-28T20:00:00+00:00"}]' > "$SB/ev.json"; run >/dev/null 2>&1; nodigest
echo '[{"uid":"j1","title":"Dentist","start":"2026-10-28T21:00:00+00:00"}]' > "$SB/ev.json"; run >/dev/null 2>&1
grep -q "Moved: Dentist to today 21:00" "$LOG" && ok "a JSON source keeps its remembered events across the update" || no "JSON change lost" "$(cat "$LOG")"

echo "watcher: PASS $PASS FAIL $FAIL"
[ "$FAIL" -eq 0 ]
