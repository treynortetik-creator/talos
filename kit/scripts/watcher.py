#!/usr/bin/env python3
"""watcher.py: quiet check-ins. Silent unless a bar is crossed; no model, no network unless you configure an ICS URL.

    python3 scripts/watcher.py [--job am|mid|pm|eve] [--dry-run] [--explain]

Three checks, each optional:
  1. SOON      a calendar event starts inside the next `soon_minutes` (default 150).
  2. DEADLINE  a dated row in memory/STATE.md (and any `deadline_files` you list) falls inside the next 48 hours.
  3. CHANGED   an event in the next 24 hours is new, moved or cancelled since the previous run.

Nothing crosses a bar: print nothing, exit 0. Something does: build ONE plain-text message of at most 60 words and
hand it to your notify command (TALOS_NOTIFY_CMD, else the "notify" path in your Chronos config). The calendar title of
the event IS in that message, so it goes to your own notify channel: read setup/quiet-checkins.md first.

Calendar source (config ${XDG_CONFIG_HOME:-~/.config}/talos/watcher.json, default none):
    {"calendar": {"type": "ics", "url": "https://example.com/cal.ics"}}          webcal:// works too
    {"calendar": {"type": "ics", "path": "~/calendars/work.ics"}}
    {"calendar": {"type": "command", "command": "bash {{TALOS_HOME}}/scripts/watcher-adapters/macos-calendar.sh"}}
    optional keys: "timezone": "Area/City" (default: the system timezone), "soon_minutes": 150, "changes_hours": 24,
                   "deadline_hours": 48, "track_days": 7, "state_file": "memory/STATE.md", "deadline_files": ["wiki/x.md"],
                   "deadlines": false (turn the STATE.md source off; it is on once a config file exists)
A command source prints either an ICS document or a JSON list of {"uid"?, "title", "start": ISO-8601, "all_day"?}.

ICS support (documented limits): VEVENT with DTSTART as UTC (Z), TZID=<IANA name>, floating, or VALUE=DATE (all-day);
RRULE with FREQ=DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, BYDAY (daily/weekly; plain weekdays only), BYMONTHDAY (monthly),
UNTIL, COUNT; EXDATE; RECURRENCE-ID overrides; STATUS:CANCELLED. NOT supported: BYDAY with an ordinal ("1MO", "-1FR"),
BYSETPOS, BYWEEKNO, BYYEARDAY, RDATE, SECONDLY..HOURLY, Windows time-zone names (treated as floating, with a warning),
VTIMEZONE blocks (the IANA name in TZID is used instead). An unsupported rule yields just the first occurrence.

State: ${XDG_STATE_HOME:-~/.local/state}/talos/<folder>-<hash>/watcher-seen.json, the same folder the hooks use. This
script writes nothing else, nowhere else, and never reads a personal vault. Python 3.9, standard library only.
Test hook: TALOS_WATCHER_NOW=<ISO-8601 with offset> pins "now"; TALOS_WATCHER_CONFIG=<file> pins the config path.
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import urllib.request

HERE = os.path.dirname(os.path.realpath(__file__))
CODE_ROOT = os.path.dirname(HERE)          # the release (plugin layout) or the agent folder (old layout): code is read from here
try:        # the agent folder, whose data this reads and writes
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from _agent_root import agent_root
    ROOT = agent_root(__file__)
except ImportError:        # a lone copy with no helper beside it: the old rule
    ROOT = CODE_ROOT
sys.path.insert(0, os.path.join(CODE_ROOT, "hooks"))
try:
    import _talos_common as C
    C.ROOT = ROOT                                   # the agent folder computed above, whatever the hooks module guessed
    STATE_DIR = C.state_dir()
except Exception:                                   # same recipe as hooks/_talos_common.py, kept in sync by hand
    base = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    STATE_DIR = os.path.join(base, "talos", "%s-%s" % (os.path.basename(ROOT) or "agent",
                                                       hashlib.sha1(ROOT.encode("utf-8")).hexdigest()[:8]))

try:
    from zoneinfo import ZoneInfo
except Exception:                                   # Python 3.9 has it; a minimal build may not
    ZoneInfo = None

UTC = dt.timezone.utc
WARNINGS = []
ICS_READ = []                                                     # not empty once an ICS calendar was read in this run
UNREADABLE = set()                                                # UIDs of events seen in the file whose start could not be read
MAX_WORDS = 60
FLIGHT = dt.timedelta(hours=26)                                   # the widest change of time zone there is (UTC-12 to UTC+14)
DEFAULTS = {"soon_minutes": 150, "changes_hours": 24, "deadline_hours": 48, "track_days": 7}
CLOSED_SECTIONS = re.compile(r"recently closed|closed|done|archive|completed", re.I)
DONE_ROW = re.compile(r"\b(?:done|closed|shipped|resolved|complete[d]?|finished|merged|killed)\b|~~", re.I)
DATE_RX = re.compile(r"\b(20\d\d)-(\d\d)-(\d\d)\b")
NOT_FINISHED = re.compile(r"\b(?:done|due)\s+by\s+[*_]*(?:(?:the|next|this|end\s+of)\s+)*(?:\d|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b)|\bnot\s+(?:yet\s+)?\w+", re.I)    # a deadline phrase or a negation is not a finished row


def warn(msg):
    if msg not in WARNINGS:
        WARNINGS.append(msg)


# --------------------------------------------------------------------------- config
def config_path():
    return os.environ.get("TALOS_WATCHER_CONFIG") or os.path.join(
        os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "talos", "watcher.json")


def load_config():
    """(config dict, error string or ''). A missing file is not an error: it means no sources."""
    p = config_path()
    try:
        with open(p, encoding="utf-8") as fh:
            cfg = json.load(fh)
        if not isinstance(cfg, dict):
            return {}, "%s is not a JSON object" % p
        return cfg, ""
    except FileNotFoundError:
        return {}, ""
    except Exception as e:
        return {}, "cannot read %s: %s" % (p, e)


def setting(cfg, key):
    try:
        return int(cfg.get(key, DEFAULTS[key]))
    except (TypeError, ValueError):
        return DEFAULTS[key]


def display_tz(cfg):
    """A tzinfo for the configured timezone name, or None meaning 'the system timezone'."""
    name = cfg.get("timezone")
    if not name:
        return None
    if ZoneInfo is None:
        warn("zoneinfo is unavailable; using the system timezone")
        return None
    try:
        return ZoneInfo(str(name))
    except Exception:
        warn("unknown timezone %r in watcher.json; using the system timezone" % name)
        return None


def now_utc():
    pinned = os.environ.get("TALOS_WATCHER_NOW")
    if pinned:
        d = dt.datetime.fromisoformat(pinned.replace("Z", "+00:00"))
        return d.astimezone(UTC) if d.tzinfo else d.astimezone().astimezone(UTC)
    return dt.datetime.now(UTC)


def localize(naive, tz):
    """Wall-clock naive datetime in tz (None = the system zone, DST rules included) -> aware UTC."""
    if tz is None:
        return naive.astimezone().astimezone(UTC)
    return naive.replace(tzinfo=tz).astimezone(UTC)


def to_local(d_utc, tz):
    return d_utc.astimezone(tz) if tz is not None else d_utc.astimezone()


# --------------------------------------------------------------------------- ICS parsing
def unfold(text):
    out = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if line[:1] in (" ", "\t") and out:
            out[-1] += line[1:]
        else:
            out.append(line)
    return out


def unescape(s):
    return s.replace("\\n", " ").replace("\\N", " ").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\")


def parse_prop(line):
    """'DTSTART;TZID=X:2026...' -> (NAME, {param: value}, value)."""
    if ":" not in line:
        return None
    head, value = line.split(":", 1)
    parts = head.split(";")
    params = {}
    for p in parts[1:]:
        if "=" in p:
            k, v = p.split("=", 1)
            params[k.upper()] = v.strip('"')
    return parts[0].upper(), params, value


def parse_dt(value, params, cfg_tz):
    """-> (aware UTC datetime, all_day bool, wall naive datetime, tzinfo-or-None-for-local, floating bool). None on failure.
    Floating = a date, or a time with no zone: that date or clock time wherever the owner is, not one instant."""
    v = value.strip()
    try:
        if params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", v):
            d = dt.datetime.strptime(v[:8], "%Y%m%d")
            return localize(d, cfg_tz), True, d, cfg_tz, True
        if v.endswith("Z"):
            d = dt.datetime.strptime(v[:-1], "%Y%m%dT%H%M%S")
            return d.replace(tzinfo=UTC), False, d, UTC, False
        d = dt.datetime.strptime(v, "%Y%m%dT%H%M%S")
    except ValueError:
        return None
    tzid = params.get("TZID")
    if tzid and ZoneInfo is not None:
        try:
            z = ZoneInfo(tzid)
            return d.replace(tzinfo=z).astimezone(UTC), False, d, z, False
        except Exception:
            warn("time zone %r is not an IANA name; those events are treated as local time" % tzid)
    elif tzid:
        warn("zoneinfo is unavailable; TZID events are treated as local time")
    return localize(d, cfg_tz), False, d, cfg_tz, True


def parse_until(value, cfg_tz):
    v = value.strip()
    try:
        if v.endswith("Z"):
            return dt.datetime.strptime(v[:-1], "%Y%m%dT%H%M%S").replace(tzinfo=UTC)
        if "T" in v:
            return localize(dt.datetime.strptime(v, "%Y%m%dT%H%M%S"), cfg_tz)
        return localize(dt.datetime.strptime(v, "%Y%m%d") + dt.timedelta(days=1, seconds=-1), cfg_tz)
    except ValueError:
        return None


def nested_end(lines, i):
    """Index of the END: that closes the component opened at lines[i] inside an event, or None when the event ends first."""
    begin = lines[i].strip().upper()
    end, depth = "END:" + begin[len("BEGIN:"):], 1
    for j in range(i + 1, len(lines)):
        u = lines[j].strip().upper()
        depth += (u == begin) - (u == end)                   # one of the same name inside it closes first
        if depth == 0 or u in ("END:VEVENT", "BEGIN:VEVENT"):
            return j if depth == 0 else None
    return None


def read_vevents(text, cfg_tz):
    events, cur = [], None
    lines, skip_to = unfold(text), -1
    for i, line in enumerate(lines):
        if i <= skip_to:
            continue
        u = line.strip().upper()
        if u == "BEGIN:VEVENT":
            cur = {"ex": []}
            continue
        if u == "END:VEVENT":
            if cur is not None and cur.get("start") is not None:
                events.append(cur)
            elif cur is not None and cur.get("uid"):
                UNREADABLE.add(cur["uid"])                   # kept as it was last time, not reported cancelled
                warn("an event's start time could not be read; it is left as it was")
            cur = None
            continue
        if cur is None:
            continue
        if u.startswith("BEGIN:"):                           # an alarm has its own UID, SUMMARY...: not the event's
            skip_to = nested_end(lines, i) or skip_to        # never closed: read on, so the event itself is not lost
            continue
        pr = parse_prop(line)
        if not pr:
            continue
        name, params, value = pr
        if name == "DTSTART":
            r = parse_dt(value, params, cfg_tz)
            if r:
                cur["start"], cur["all_day"], cur["wall"], cur["tz"], cur["floating"] = r
        elif name == "SUMMARY":
            cur["title"] = unescape(value).strip()
        elif name == "UID":
            cur["uid"] = value.strip()
        elif name == "STATUS":
            cur["cancelled"] = value.strip().upper() == "CANCELLED"
        elif name == "RRULE":
            cur["rrule"] = value.strip()
        elif name == "EXDATE":
            for part in value.split(","):
                r = parse_dt(part, params, cfg_tz)
                if r:
                    cur["ex"].append(r[0])
        elif name == "RECURRENCE-ID":
            r = parse_dt(value, params, cfg_tz)
            if r:
                cur["rid"] = r[0]
    return events


WD = {"MO": 0, "TU": 1, "WE": 2, "TH": 3, "FR": 4, "SA": 5, "SU": 6}


def parse_rrule(s):
    r = {}
    for part in s.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            r[k.upper()] = v
    return r


def wall_occurrences(ev, horizon_wall):
    """Yield naive wall-clock occurrences >= DTSTART up to horizon_wall (a naive datetime), from a supported RRULE."""
    d0 = ev["wall"]
    rule = parse_rrule(ev["rrule"])
    freq = rule.get("FREQ", "").upper()
    try:
        interval = max(1, int(rule.get("INTERVAL", "1")))
    except ValueError:
        interval = 1
    byday_raw = [x for x in rule.get("BYDAY", "").split(",") if x]
    if any(not re.fullmatch(r"[A-Z]{2}", x.upper()) for x in byday_raw):
        warn("RRULE with an ordinal BYDAY (e.g. 1MO) is not supported: only the first occurrence is used")
        yield d0
        return
    byday = sorted(WD[x.upper()] for x in byday_raw if x.upper() in WD)
    for unsupported in ("BYSETPOS", "BYWEEKNO", "BYYEARDAY", "BYMONTH"):
        if unsupported in rule:
            warn("RRULE %s is not supported: only the first occurrence is used" % unsupported)
            yield d0
            return
    if freq not in ("DAILY", "WEEKLY", "MONTHLY", "YEARLY"):
        warn("RRULE FREQ=%s is not supported: only the first occurrence is used" % (freq or "?"))
        yield d0
        return
    if freq == "MONTHLY" and "BYMONTHDAY" in rule:
        try:
            ok_days = all(1 <= int(x) <= 31 for x in rule["BYMONTHDAY"].split(","))
        except ValueError:
            ok_days = False
        if not ok_days:
            warn("RRULE BYMONTHDAY %s is not supported: only the first occurrence is used" % rule["BYMONTHDAY"])
            yield d0
            return
    count = None
    if "COUNT" in rule:
        try:
            count = int(rule["COUNT"])
        except ValueError:
            count = None
    t = d0.time()
    n = 0

    def cands():
        k = 0
        while True:
            if freq == "DAILY":
                d = d0.date() + dt.timedelta(days=k * interval)
                if not byday or d.weekday() in byday:
                    yield dt.datetime.combine(d, t)
            elif freq == "WEEKLY":
                monday = d0.date() - dt.timedelta(days=d0.weekday()) + dt.timedelta(weeks=k * interval)
                for wd in (byday or [d0.weekday()]):
                    yield dt.datetime.combine(monday + dt.timedelta(days=wd), t)
            elif freq == "MONTHLY":
                m0 = d0.year * 12 + d0.month - 1 + k * interval
                y, mo = divmod(m0, 12)
                days = []
                for x in (rule.get("BYMONTHDAY") or str(d0.day)).split(","):
                    try:
                        days.append(int(x))
                    except ValueError:
                        pass
                for day in sorted(days):
                    try:
                        yield dt.datetime(y, mo + 1, day, t.hour, t.minute, t.second)
                    except ValueError:
                        pass                                  # e.g. the 31st in a 30-day month: skipped, per RFC 5545
            else:
                try:
                    yield d0.replace(year=d0.year + k * interval)
                except ValueError:
                    pass
            k += 1
            if k > 20000:
                return

    until = parse_until(rule["UNTIL"], ev["tz"]) if "UNTIL" in rule else None
    for w in cands():
        if w < d0:
            continue
        if w > horizon_wall:
            return
        if until is not None and localize_event(w, ev) > until:
            return
        n += 1
        yield w
        if count is not None and n >= count:
            return


def localize_event(wall, ev):
    tz = ev["tz"]
    if tz is UTC:
        return wall.replace(tzinfo=UTC)
    return localize(wall, tz)


def expand_ics(text, cfg_tz, lo, hi):
    """VEVENTs -> flat list of {key, id, title, start(aware UTC), all_day, at?} whose start is in [lo, hi] (at: see marks)."""
    ICS_READ.append(True)
    raw = read_vevents(text, cfg_tz)
    overrides = {}
    for e in raw:
        if e.get("rid") is not None:
            overrides[(e.get("uid", ""), e["rid"])] = e
    out = []

    def add(uid, key_when, e, start, wall):
        if e.get("cancelled") or not (lo <= start <= hi):
            return
        name = uid or e.get("title", "")
        ev = {"key": "%s|%s" % (name, key_when.strftime("%Y%m%dT%H%M%SZ")), "id": name,
              "title": e.get("title") or "(no title)", "start": start, "all_day": bool(e.get("all_day"))}
        if e["floating"]:
            ev["at"] = wall
        out.append(ev)

    for e in raw:
        uid = e.get("uid", "")
        if e.get("rid") is not None:
            continue                                         # handled through its master (or below, if orphaned)
        if not e.get("rrule"):
            add(uid, e["start"], e, e["start"], e["wall"])
            continue
        horizon_wall = (hi + dt.timedelta(days=2)).replace(tzinfo=None)
        for w in wall_occurrences(e, horizon_wall):
            occ = localize_event(w, e)
            if occ in e["ex"]:
                continue
            ov = overrides.pop((uid, occ), None)
            if ov is not None:
                add(uid, occ, ov, ov["start"], ov["wall"])
            else:
                add(uid, occ, e, occ, w)
    for (uid, rid), ov in overrides.items():                 # overrides whose master was not in the file
        add(uid, rid, ov, ov["start"], ov["wall"])
    return out


def parse_iso(v, cfg_tz):
    """-> (aware UTC datetime, date-only bool, the naive date and time as written, has-an-offset bool)."""
    s = str(v).strip().replace("Z", "+00:00")
    if re.fullmatch(r"\d{4}-\d\d-\d\d", s):
        d = dt.datetime.strptime(s, "%Y-%m-%d")
        return localize(d, cfg_tz), True, d, False
    d = dt.datetime.fromisoformat(s)
    return (d.astimezone(UTC) if d.tzinfo else localize(d, cfg_tz)), False, d.replace(tzinfo=None), d.tzinfo is not None


def events_from_json(text, cfg_tz, lo, hi):
    data = json.loads(text)
    if isinstance(data, dict):
        data = data.get("events", [])
    out = []
    for it in data:
        try:
            instant, date_only, written, zoned = parse_iso(it["start"], cfg_tz)
        except Exception:
            warn("an event from the command had no usable start and was skipped")
            continue
        title = str(it.get("title") or "(no title)").strip()
        uid = str(it.get("uid") or hashlib.sha1((title + instant.isoformat()).encode()).hexdigest()[:12])
        ev = {"key": "%s|%s" % (uid, "x" if it.get("uid") else instant.strftime("%Y%m%dT%H%M%SZ")), "id": uid if it.get("uid") else title,
              "title": title, "start": instant, "all_day": bool(it.get("all_day", date_only))}
        if ev["all_day"]:
            # a date: the one written when the time beside it is midnight, else the local date of that instant
            day = written if written.time() == dt.time(0) else to_local(instant, cfg_tz)
            ev["at"] = dt.datetime(day.year, day.month, day.day)
            ev["start"] = localize(ev["at"], cfg_tz)
        elif not zoned:
            ev["at"] = written                               # a floating time, or an ordinary meeting printed in local time
        if not date_only:
            ev["instant"] = instant                          # so it is unchanged if either reading is
        if lo <= ev["start"] <= hi:
            out.append(ev)
    return out


# --------------------------------------------------------------------------- calendar sources
class SourceError(Exception):
    """str(e) is what the owner reads in the message; e.detail (if any) is the technical part, written to the log line only."""
    def __init__(self, msg, detail=""):
        Exception.__init__(self, msg)
        self.detail = detail


def complete_ics(text):
    t = text.upper()
    return "BEGIN:VCALENDAR" in t and t.rstrip().endswith("END:VCALENDAR")


def fetch_calendar(cfg, lo, hi, cfg_tz):
    """-> list of events, or raises SourceError with a short one-line reason. None config -> []."""
    cal = cfg.get("calendar") or {"type": "none"}
    typ = str(cal.get("type", "none")).lower()
    if typ == "none":
        return []
    if typ == "ics":
        if cal.get("url"):
            url = str(cal["url"]).replace("webcal://", "https://", 1)
            if not url.lower().startswith(("https://", "http://")):
                raise SourceError("calendar url must be http(s) or webcal")
            try:
                import _addr        # the address check; a lone copy of this file without it refuses rather than fetch unchecked
            except ImportError:
                raise SourceError("the address check (_addr.py) is missing, so the ICS url is not fetched")
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "talos-watcher"})
                # every connection, the first and each redirect, goes through the address check; only a calendar the owner
                # put on this machine may reach loopback
                opener = _addr.build_opener(local_server=_addr.local_server_of(url))
                with opener.open(req, timeout=20) as r:
                    text = r.read(5_000_000).decode("utf-8", "replace")
            except Exception as e:
                if isinstance(getattr(e, "reason", None), _addr.BlockedAddressError):
                    raise SourceError("the ICS url is refused: %s" % e.reason)
                raise SourceError("could not fetch the ICS url (%s; %s)" % (type(e).__name__, _addr.NO_PROXY))
        elif cal.get("path"):
            try:
                with open(os.path.expanduser(str(cal["path"])), encoding="utf-8", errors="replace") as fh:
                    text = fh.read(5_000_000)
            except OSError as e:
                raise SourceError("could not read the ICS file (%s)" % type(e).__name__)
        else:
            raise SourceError('calendar type "ics" needs "url" or "path"')
        if not complete_ics(text):
            # a login page, an error page, or a file cut short is not an empty (or smaller) calendar
            raise SourceError("The calendar answer was cut off or wasn't a calendar, so nothing was changed.",
                              "no whole calendar in the answer: it needs BEGIN:VCALENDAR and ends with END:VCALENDAR")
        return expand_ics(text, cfg_tz, lo, hi)
    if typ == "command":
        cmd = str(cal.get("command") or "").strip()
        if not cmd:
            raise SourceError('calendar type "command" needs "command"')
        cmd = cmd.replace("{{TALOS_HOME}}", shlex.quote(ROOT))
        try:
            env = dict(os.environ, WATCHER_FROM=to_local(lo, cfg_tz).strftime("%Y-%m-%d"),
                       WATCHER_TO=(to_local(hi, cfg_tz) + dt.timedelta(days=1)).strftime("%Y-%m-%d"))
            r = subprocess.run(shlex.split(os.path.expanduser(cmd)), capture_output=True, text=True, timeout=60, env=env)
        except subprocess.TimeoutExpired:
            raise SourceError("the calendar command timed out after 60 s")
        except (OSError, ValueError) as e:
            raise SourceError("the calendar command could not start (%s)" % type(e).__name__)
        if r.returncode != 0:
            reason = (r.stderr or r.stdout or "").strip().splitlines()
            raise SourceError("the calendar command failed (exit %d)%s" % (r.returncode, ": " + reason[0][:100] if reason else ""))
        out = r.stdout.strip()
        try:
            if out.upper().startswith("BEGIN:VCALENDAR"):
                if not complete_ics(out):
                    raise SourceError("The calendar command's answer stopped early, so nothing was changed.",
                                      "the command printed BEGIN:VCALENDAR but no END:VCALENDAR at the end")
                return expand_ics(out, cfg_tz, lo, hi)
            if out[:1] in ("[", "{"):
                return events_from_json(out, cfg_tz, lo, hi)
            if not out:
                return []
        except SourceError:
            raise
        except Exception as e:
            raise SourceError("the calendar command output could not be parsed (%s)" % type(e).__name__)
        raise SourceError("the calendar command printed neither ICS nor JSON")
    raise SourceError("unknown calendar type %r (use none, ics or command)" % typ)


# --------------------------------------------------------------------------- deadlines
def row_text(row):
    s = DATE_RX.sub("", row)
    s = re.sub(r"[|*_`~#>\[\]]", " ", s)
    s = re.sub(r"^\s*[-+]\s+", "", s)
    s = re.sub(r"\s+", " ", s).strip(" -:")
    return " ".join(s.split()[:7]) or "(untitled row)"


def deadline_items(cfg, now, tz):
    """Dated rows inside the next deadline_hours. Returns (items, sources_used). Item = (date, text, key)."""
    files = [os.path.join(ROOT, str(cfg.get("state_file") or os.path.join("memory", "STATE.md")))]
    for f in cfg.get("deadline_files") or []:
        files.append(os.path.join(ROOT, str(f)))
    today = to_local(now, tz).date()
    last = to_local(now + dt.timedelta(hours=setting(cfg, "deadline_hours")), tz).date()
    items, used = [], []
    for p in files:
        p = os.path.realpath(p)
        if not (p == ROOT or p.startswith(ROOT + os.sep)) or not os.path.isfile(p):
            continue                                              # only files inside the agent folder; a missing one is fine
        try:
            text = open(p, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        used.append(os.path.relpath(p, ROOT))
        section = ""
        for line in text.splitlines():
            m = re.match(r"^#{1,4}\s+(.+)$", line)
            if m:
                section = m.group(1)
                continue
            s = line.strip()
            if not s or s.startswith(">") or CLOSED_SECTIONS.search(section):
                continue
            if not (s.startswith("|") or re.match(r"^[-*+]\s+\S", s)):
                continue
            if DONE_ROW.search(NOT_FINISHED.sub(" ", s)):
                continue
            for dm in DATE_RX.finditer(s):
                try:
                    d = dt.date(int(dm.group(1)), int(dm.group(2)), int(dm.group(3)))
                except ValueError:
                    continue
                if today <= d <= last:
                    txt = row_text(s)
                    items.append((d, txt, "deadline|%s|%s" % (hashlib.sha1(txt.encode()).hexdigest()[:10], d.isoformat())))
                    break
    items.sort()
    return items, used


# --------------------------------------------------------------------------- seen-state
def seen_path():
    return os.path.join(STATE_DIR, "watcher-seen.json")


def load_seen():
    try:
        with open(seen_path(), encoding="utf-8") as fh:
            d = json.load(fh)
        if isinstance(d, dict):
            return d
    except (OSError, ValueError):
        pass
    return {}


def events_digest(events):
    return hashlib.sha1(json.dumps(events, sort_keys=True).encode()).hexdigest()


def baseline(seen):
    """-> (the remembered events to compare with, or None; events an older version saved that cannot be compared with).

    Before #2197 an alarm's lines were saved as the event's, so what such a version remembers of an ICS calendar can be wrong in
    any way. It never wrote events_digest and leaves an existing one as it is (also after going back to it). JSON was never affected."""
    events = seen.get("events")
    if not isinstance(events, dict):
        return None, {}
    if ICS_READ and seen.get("events_digest") != events_digest(events):
        return None, events
    return events, {}


def save_seen(d):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = seen_path() + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(d, fh, indent=1, sort_keys=True)
    os.replace(tmp, seen_path())


def remember(e, begun):
    """The stored form of an event: "at" = its date or clock time if it has one, "start" = an instant ("both": either may hold)."""
    v = {"start": e.get("instant", e["start"]).isoformat(), "title": e["title"], "id": e["id"]}
    if "at" in e:
        v["at"] = e["at"].isoformat()
        if "instant" in e:
            v["both"] = True
    if begun:
        v["begun"] = True
    return v


def take_snapshot(listed, begun_before, prev, untold=()):
    """What to remember: {key: event}. Two events can share a key (one uid on two rows); the earlier one is kept under "also", so
    neither looks new next time. An event in a change that was left out of the message (untold) is stored as it was before."""
    out = {}

    def put(k, v):
        other = out.pop(k, None)
        if other:
            also = other.pop("also", [])
            v["also"] = also if other == v else also + [other]
        out[k] = v

    skip = {id(c[1]) for c in untold}
    for begun in (True, False):                                   # begun first: one still ahead is the entry that can be moved or cancelled
        for e in listed:
            if (e["start"] < begun_before) == begun and id(e) not in skip:
                put(e["key"], remember(e, begun))
    for k, v in prev.items():                                     # an event that is in the file but could not be read stays as it was
        if k not in out and k.split("|", 1)[0] in UNREADABLE:
            out[k] = v
    for c in untold:
        if c[2] in prev:
            put(c[2], {f: x for f, x in prev[c[2]].items() if f != "also"})
    return out


def stored_times(v, tz):
    """The instants a remembered event may mean today. A date or clock time is read again in today's time zone."""
    out = [localize(dt.datetime.fromisoformat(v["at"]), tz)] if v.get("at") else []
    if not out or v.get("both"):
        out.append(dt.datetime.fromisoformat(v["start"]))
    return out


def event_times(e):
    return [e["start"], e.get("instant", e["start"])]


def marks(key, name, times):
    """An event for comparing: its key or its id, at a time. A remembered event and a listed one that share a mark are the same
    event at the same time. Nothing else decides that nobody touched it, so a change of time zone cannot look like an edit."""
    return {(n, t) for n in (key, name) for t in times}


# --------------------------------------------------------------------------- message
def clean(t):
    return re.sub(r"[*_`\[\]~#]", "", t).strip()


def clip_title(t, n=5):
    w = clean(t).split()
    return " ".join(w[:n]) + ("..." if len(w) > n else "")


def fmt_clock(d_utc, tz):
    return to_local(d_utc, tz).strftime("%H:%M")


def fmt_day(d_utc, tz, now):
    a, b = to_local(d_utc, tz).date(), to_local(now, tz).date()
    return "today" if a == b else ("tomorrow" if (a - b).days == 1 else a.strftime("%a"))


def compose_message(job, soon, deadlines, changes, errors, tz, now):
    """-> (message, kept): the message, and the (kind, item) pairs whose whole text is in it. The 60-word cut drops whole items from
    the end (and says so with "..."), so what is returned as kept is exactly what the owner can read."""
    parts = []
    for e in soon[:3]:
        mins = int((e["start"] - now).total_seconds() // 60)
        parts.append((("soon", e), "%s %s (in %dm)." % (fmt_clock(e["start"], tz), clip_title(e["title"]), max(mins, 0))))
    for it in deadlines[:3]:
        parts.append((("deadline", it), "Due %s: %s." % (it[0].strftime("%a %m-%d"), clip_title(it[1], 6))))
    for c in changes[:3]:
        kind, e = c[0], c[1]
        if kind == "moved":
            parts.append((("change", c), "Moved: %s to %s %s." % (clip_title(e["title"], 4), fmt_day(e["start"], tz, now), fmt_clock(e["start"], tz))))
        elif kind == "new":
            parts.append((("change", c), "New: %s %s %s." % (clip_title(e["title"], 4), fmt_day(e["start"], tz, now), fmt_clock(e["start"], tz))))
        else:
            parts.append((("change", c), "Canceled: %s." % clip_title(e["title"], 4)))
    for er in errors[:1]:
        parts.append((("error", er), "Calendar source problem: %s." % er.rstrip(".")))
    head = "Talos %s check-in." % job if job else "Talos check-in."
    used, kept, cut = len(head.split()), [], False
    out = [head]
    room = MAX_WORDS if used + sum(len(t.split()) for _, t in parts) <= MAX_WORDS else MAX_WORDS - 1     # room for "..." when cutting
    for ref, text in parts:
        n = len(text.split())
        if used + n > room:
            cut = True
            break
        out.append(text)
        kept.append(ref)
        used += n
    if cut:
        out.append("...")
    return " ".join(out), kept


# --------------------------------------------------------------------------- notify
def notify_command():
    cmd = os.environ.get("TALOS_NOTIFY_CMD", "").strip()
    if cmd:
        return cmd
    try:
        p = os.environ.get("CHRONOS_CONFIG") or os.path.expanduser("~/.config/chronos/config.json")
        with open(os.path.expanduser(p), encoding="utf-8") as fh:
            return str(json.load(fh).get("notify") or "").strip()
    except Exception:
        return ""


def deliver(msg):
    """True when the notify command accepted the message. Prints one stderr line on failure; never raises."""
    cmd = notify_command()
    if not cmd:
        sys.stderr.write("watcher: a bar was crossed but no notify command is configured (TALOS_NOTIFY_CMD or the Chronos 'notify' path).\n")
        print(msg)
        return False
    try:
        r = subprocess.run(shlex.split(os.path.expanduser(cmd)) + [msg], capture_output=True, text=True, timeout=60)
    except (OSError, ValueError, subprocess.TimeoutExpired) as e:
        sys.stderr.write("watcher: notify command failed to run (%s)\n" % type(e).__name__)
        return False
    if r.returncode != 0:
        sys.stderr.write("watcher: notify command exited %d\n" % r.returncode)
        return False
    return True


# --------------------------------------------------------------------------- main
def deadlines_active(cfg):
    """The STATE.md source is opt-in by having a config file at all (an empty {} is enough); "deadlines": false turns it off."""
    if not os.path.isfile(config_path()) or cfg.get("deadlines", True) is False:
        return False
    state_rel = str(cfg.get("state_file") or os.path.join("memory", "STATE.md"))
    return os.path.isfile(os.path.join(ROOT, state_rel)) or bool(cfg.get("deadline_files"))


def explain(cfg, err):
    cal = (cfg.get("calendar") or {}) if cfg else {}
    typ = str(cal.get("type", "none")).lower() if cal else "none"
    state_rel = str(cfg.get("state_file") or os.path.join("memory", "STATE.md")) if cfg else os.path.join("memory", "STATE.md")
    state_file = os.path.join(ROOT, state_rel)
    deadlines_on = deadlines_active(cfg)
    lines = ["config file: %s (%s)" % (config_path(), "found" if os.path.isfile(config_path()) else "not found")]
    if err:
        lines.append("config problem: %s" % err)
    lines.append("seen-state: %s" % seen_path())
    lines.append("timezone: %s" % (cfg.get("timezone") or "system default"))
    lines.append("notify: %s" % (notify_command() or "none configured (TALOS_NOTIFY_CMD or Chronos 'notify')"))
    lines.append("calendar source: %s" % (typ if typ != "none" else "none"))
    lines.append("deadline source: %s (%s)" % (state_rel, "active" if deadlines_on else "inactive: needs a config file and the file present"))
    lines.append("windows: soon %d min, changes %d h, deadlines %d h, tracking %d days" % tuple(
        setting(cfg, k) for k in ("soon_minutes", "changes_hours", "deadline_hours", "track_days")))
    active = []
    if typ != "none":
        active.append("calendar (%s)" % typ)
    if deadlines_on:
        active.append("deadlines (%s)" % state_rel)
    lines.append("active sources: %s" % (", ".join(active) if active else "none"))
    if not active:
        lines.append("no sources configured")
    return "\n".join(lines)


def run(args):
    cfg, cfg_err = load_config()
    if args.explain:
        print(explain(cfg, cfg_err))
        return 0
    if cfg_err:
        sys.stderr.write("watcher: %s\n" % cfg_err)
        return 1
    now = now_utc()
    tz = display_tz(cfg)
    cal_on = str((cfg.get("calendar") or {}).get("type", "none")).lower() != "none"
    state_rel = str(cfg.get("state_file") or os.path.join("memory", "STATE.md"))
    dl_on = deadlines_active(cfg)
    if not cal_on and not dl_on:
        return 0                                                  # unconfigured: silent

    seen = load_seen()
    alerted = seen.get("alerted") if isinstance(seen.get("alerted"), dict) else {}
    horizon = now + dt.timedelta(days=max(1, setting(cfg, "track_days")))
    begun_before = now - dt.timedelta(minutes=1)
    listed, events, errors = [], None, []
    if cal_on:
        try:
            # wide enough that a change of time zone cannot carry an event that is still in the calendar out of the list
            listed = fetch_calendar(cfg, begun_before - FLIGHT, horizon + FLIGHT, tz)
            events = [e for e in listed if e["start"] >= begun_before]
        except SourceError as e:
            sig = hashlib.sha1(str(e).encode()).hexdigest()[:10]
            if seen.get("last_error") != sig:                     # report a given failure once, not every run
                errors.append(str(e))
            seen["last_error"] = sig
            sys.stderr.write("watcher: %s%s\n" % (e, " (%s)" % e.detail if getattr(e, "detail", "") else ""))
        except Exception as e:                                    # a parser bug must not become a traceback
            errors.append("calendar parsing failed (%s)" % type(e).__name__)
            sys.stderr.write("watcher: calendar parsing failed (%s)\n" % type(e).__name__)

    soon, changes, snapshot = [], [], None                        # a change = (kind, event, the key it was remembered under or None)
    new_alerts = {}
    soon_keys = {}
    if events is not None:
        seen.pop("last_error", None)
        prev, outdated = baseline(seen)
        # an event that has begun is remembered too: a flight west can put its local time ahead again, and then it is not new
        snapshot = take_snapshot(listed, begun_before, prev or {})
        # an event the older version already announced as soon, by this title and time, is not announced again under its own id
        told = {(v["title"], v["start"]) for k, v in outdated.items() if "soon|%s|%s" % (k, v["start"]) in alerted}
        soon_end = now + dt.timedelta(minutes=setting(cfg, "soon_minutes"))
        for e in sorted(events, key=lambda x: x["start"]):
            k = "soon|%s|%s" % (e["key"], e["start"].isoformat())
            if not e["all_day"] and now <= e["start"] <= soon_end and k not in alerted:
                if (e["title"], e["start"].isoformat()) in told:
                    new_alerts[k] = now.isoformat()
                    continue
                soon.append(e)
                soon_keys[id(e)] = k
        if prev is not None:                                      # no baseline on the first run: record, do not alert
            ch_end = now + dt.timedelta(hours=setting(cfg, "changes_hours"))
            adds, gone = [], []
            old_times = {k: stored_times(v, tz) for k, v in prev.items()}
            old_marks = {k: marks(k, v.get("id", k), old_times[k]) for k, v in prev.items()}
            was = set().union(*old_marks.values(), *(marks(k, a["id"], stored_times(a, tz)) for k, v in prev.items() for a in v.get("also", [])))
            still = set().union(*(marks(e["key"], e["id"], event_times(e)) for e in listed))
            left = {k: old_times[k] for k, v in prev.items() if not v.get("begun") and old_marks[k].isdisjoint(still)}
            for e in events:
                k = e["key"]
                if k in left:
                    if e["start"] <= ch_end or min(left[k]) <= ch_end:
                        changes.append(("moved", e, k))
                elif e["start"] <= ch_end and marks(k, e["id"], event_times(e)).isdisjoint(was):
                    adds.append(e)
            ahead = {e["key"] for e in events}
            for k, times in left.items():
                old = next((t for t in times if now <= t <= ch_end), None)
                if old and k not in ahead and k.split("|", 1)[0] not in UNREADABLE:
                    gone.append({"title": prev[k]["title"], "start": old, "times": times, "all_day": False, "key": k})
            for a in list(adds):                                  # same title and time under another id: nothing to tell
                m = next((g for g in gone if g["title"] == a["title"] and a["start"] in g["times"]), None)
                if m:
                    gone.remove(m)
                    adds.remove(a)
            for a in adds:                                        # same title gone and added = a move by a source with no stable uid
                m = next((g for g in gone if g["title"] == a["title"]), None)
                if m:
                    gone.remove(m)
                    changes.append(("moved", a, m["key"]))
                else:
                    changes.append(("new", a, None))
            for g in gone:
                changes.append(("cancelled", g, g["key"]))
            changes = [c for c in changes if "chg|%s" % hashlib.sha1(
                ("%s|%s|%s" % (c[0], c[1]["title"], c[1]["start"].isoformat())).encode()).hexdigest()[:12] not in alerted]

    deadlines = []
    if dl_on:
        items, _ = deadline_items(cfg, now, tz)
        for it in items:
            if it[2] not in alerted:
                deadlines.append(it)

    if not (soon or deadlines or changes or errors):
        if args.dry_run:
            sys.stderr.write("watcher: dry run, nothing crossed a bar\n")
        else:
            commit(seen, snapshot, alerted, new_alerts, now, args.job)
        for w in WARNINGS:
            sys.stderr.write("watcher: %s\n" % w)
        return 0

    msg, kept = compose_message(args.job, soon, deadlines, changes, errors, tz, now)
    # Only what the final text names (after the three-item and 60-word cuts) counts as announced. A soon event or deadline left out is
    # simply not marked, so it comes up again. A change is found by comparing with the remembered events, so each change left out
    # is remembered as it was before (a move at its old time, a cancellation still there, a new event not at all): the next run
    # finds it again.
    shown = {id(ref) for kind, ref in kept if kind == "change"}
    if snapshot is not None:
        prev, _ = baseline(seen)
        snapshot = take_snapshot(listed, begun_before, prev or {}, [c for c in changes if id(c) not in shown])
    for kind, ref in kept:
        if kind == "soon":
            new_alerts[soon_keys[id(ref)]] = now.isoformat()
        elif kind == "deadline":
            new_alerts[ref[2]] = now.isoformat()
        elif kind == "change":
            new_alerts["chg|%s" % hashlib.sha1(("%s|%s|%s" % (ref[0], ref[1]["title"], ref[1]["start"].isoformat())).encode()).hexdigest()[:12]] = now.isoformat()
    for w in WARNINGS:
        sys.stderr.write("watcher: %s\n" % w)
    if args.dry_run:
        print(msg)
        return 0
    if deliver(msg):
        commit(seen, snapshot, alerted, new_alerts, now, args.job)
        return 0
    return 1


def commit(seen, snapshot, alerted, new_alerts, now, job):
    """Persist after a successful run (or delivery). A failed delivery leaves state alone so the next run retries."""
    cutoff = now - dt.timedelta(days=14)
    kept = {}
    for k, v in list(alerted.items()) + list(new_alerts.items()):
        try:
            if dt.datetime.fromisoformat(v) >= cutoff:
                kept[k] = v
        except ValueError:
            pass
    seen["alerted"] = kept
    if snapshot is not None:
        seen["events"], seen["events_digest"] = snapshot, events_digest(snapshot)
    seen["last_run"] = now.isoformat()
    if job:
        seen.setdefault("jobs", {})[job] = now.isoformat()        # the per-job marker
    try:
        save_seen(seen)
    except OSError as e:
        sys.stderr.write("watcher: could not write the seen-state file (%s)\n" % type(e).__name__)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Quiet check-ins: silent unless a bar is crossed.")
    ap.add_argument("--job", choices=["am", "mid", "pm", "eve"], default="", help="label for the message and the marker")
    ap.add_argument("--dry-run", action="store_true", help="print the message, send nothing, leave the seen-state untouched")
    ap.add_argument("--explain", action="store_true", help="show the config and which sources are active")
    args = ap.parse_args(argv)
    try:
        return run(args)
    except Exception as e:                                        # last resort: one line, never a traceback
        sys.stderr.write("watcher: unexpected error (%s: %s)\n" % (type(e).__name__, str(e)[:120]))
        return 1


if __name__ == "__main__":
    sys.exit(main())
