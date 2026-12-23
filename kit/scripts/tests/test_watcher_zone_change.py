"""The Mac changes time zone between two quiet check-ins. Nobody touched the calendar."""
import json, os, shlex, shutil, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
WATCHER = os.path.join(os.path.dirname(HERE), "watcher.py")
ADAPTER = os.path.join(os.path.dirname(HERE), "watcher-adapters", "macos-calendar.sh")
ICS = "\r\n".join(["BEGIN:VCALENDAR", "VERSION:2.0",
    "BEGIN:VEVENT", "UID:bday", "SUMMARY:Anna birthday", "DTSTART;VALUE=DATE:20261007", "END:VEVENT",
    "BEGIN:VEVENT", "UID:rent", "SUMMARY:Rent due", "DTSTART;VALUE=DATE:20261007", "END:VEVENT",
    "BEGIN:VEVENT", "UID:trip", "SUMMARY:Conference day two", "DTSTART;VALUE=DATE:20261007", "END:VEVENT",
    "BEGIN:VEVENT", "UID:real", "SUMMARY:Board call", "DTSTART:%s", "END:VEVENT", "END:VCALENDAR", ""])

class ZoneMove(unittest.TestCase):
    notify = ""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "agent")
        os.makedirs(os.path.join(self.root, "memory")); os.makedirs(os.path.join(self.root, "scripts"))
        self.ics = os.path.join(self.root, "cal.ics")
        self.cfg = os.path.join(self.root, "watcher.json")
        self.sent = os.path.join(self.root, "sent.txt")
        self.home = os.path.join(self.tmp.name, "home"); os.makedirs(self.home)
        with open(self.cfg, "w") as f:
            json.dump({"calendar": {"type": "ics", "path": self.ics}, "deadlines": False}, f)
        self.cal("20261007T200000Z")
    def tearDown(self):
        self.tmp.cleanup()
    def cal(self, start):
        with open(self.ics, "w", newline="") as f:
            f.write(ICS % start)
    def run_at(self, now, tz):
        env = {"PATH": os.environ["PATH"], "HOME": self.home, "TZ": tz, "TALOS_WATCHER_NOW": now, "TALOS_WATCHER_CONFIG": self.cfg,
               "TALOS_HOME": self.root, "CLAUDE_PROJECT_DIR": self.root, "XDG_STATE_HOME": os.path.join(self.home, "state")}
        if self.notify:
            env["TALOS_NOTIFY_CMD"] = self.notify
        r = subprocess.run([sys.executable, WATCHER, "--job", "am"], env=env, cwd=self.root, capture_output=True, text=True, timeout=30)
        return r.stdout.strip(), r.stderr.strip()
    def test_control_no_move(self):
        self.run_at("2026-10-06T14:00:00+00:00", "America/New_York")
        out, err = self.run_at("2026-10-06T17:00:00+00:00", "America/New_York")
        self.assertNotIn("Moved", out, err)
    def test_flight_does_not_move_all_day_events(self):
        self.run_at("2026-10-06T14:00:00+00:00", "America/New_York")
        out, err = self.run_at("2026-10-06T17:00:00+00:00", "America/Chicago")
        self.assertNotIn("Moved", out)
    def test_a_real_move_is_still_told(self):
        self.run_at("2026-10-06T14:00:00+00:00", "America/New_York")
        self.cal("20261006T210000Z")
        out, err = self.run_at("2026-10-06T17:00:00+00:00", "America/Chicago")
        self.assertIn("Board call", out)
    # ---- the same rule for the other kinds of event
    def events(self, *evs):
        """Each event is (uid, title, [property lines])."""
        lines = ["BEGIN:VCALENDAR", "VERSION:2.0"]
        for uid, title, props in evs:
            lines += ["BEGIN:VEVENT", "UID:" + uid, "SUMMARY:" + title] + props + ["END:VEVENT"]
        with open(self.ics, "w", newline="") as f:
            f.write("\r\n".join(lines + ["END:VCALENDAR", ""]))

    def command(self, rows):
        """Switch to a command source that prints these rows as JSON."""
        out = os.path.join(self.root, "out.json")
        with open(out, "w") as f:
            json.dump(rows, f)
        with open(self.cfg, "w") as f:
            json.dump({"calendar": {"type": "command", "command": "cat " + shlex.quote(out)}, "deadlines": False}, f)

    def quiet(self, now, tz):
        """This check-in says nothing (so its state is kept)."""
        out, err = self.run_at(now, tz)
        self.assertEqual("", out)
        self.assertEqual("", err.replace("watcher: time zone 'Eastern Standard Time' is not an IANA name; those events are treated as local time", ""))

    def state_file(self):
        for d, _, names in os.walk(self.home):
            if "watcher-seen.json" in names:
                return os.path.join(d, "watcher-seen.json")
        self.fail("no state file")

    NY, CHI = "America/New_York", "America/Chicago"

    def test_floating_and_unknown_zone_events(self):
        self.events(("pill", "Take pill", ["DTSTART:20261007T090000"]),
                    ("win", "Outlook call", ["DTSTART;TZID=Eastern Standard Time:20261007T090000"]))
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.quiet("2026-10-06T17:00:00+00:00", self.CHI)
        self.quiet("2026-10-06T18:00:00+00:00", self.NY)

    def test_floating_event_really_moved(self):
        self.events(("pill", "Take pill", ["DTSTART:20261007T090000"]))
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.events(("pill", "Take pill", ["DTSTART:20261007T080000"]))        # 8:00 in Chicago is the old instant, but it did move
        self.assertIn("Moved: Take pill to tomorrow 08:00", self.run_at("2026-10-06T17:00:00+00:00", self.CHI)[0])

    def test_all_day_event_really_moved_a_day(self):
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]))
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261008"]))
        self.assertIn("Anna birthday", self.run_at("2026-10-06T17:00:00+00:00", self.CHI)[0])

    def test_repeating_events_and_overrides(self):
        self.events(("w", "Bin day", ["DTSTART;VALUE=DATE:20260901", "RRULE:FREQ=DAILY"]),
                    ("f", "Walk", ["DTSTART:20260901T190000", "RRULE:FREQ=DAILY"]),
                    ("f", "Walk", ["RECURRENCE-ID:20261007T190000", "DTSTART:20261007T200000"]),
                    ("orphan", "Lone day", ["RECURRENCE-ID;VALUE=DATE:20261007", "DTSTART;VALUE=DATE:20261007"]),
                    ("z", "Standup", ["DTSTART;TZID=America/New_York:20260901T200000", "RRULE:FREQ=DAILY"]))
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.quiet("2026-10-06T17:00:00+00:00", self.CHI)

    def test_flying_east_does_not_cancel_a_day_that_has_begun(self):
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]), ("p", "Take pill", ["DTSTART:20261007T003000"]))
        self.quiet("2026-10-07T02:30:00+00:00", self.CHI)
        self.quiet("2026-10-07T05:00:00+00:00", self.NY)                       # 01:00 on the 7th there

    def test_flying_west_does_not_make_today_new_again(self):
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]))
        self.quiet("2026-10-06T10:00:00+00:00", "Asia/Tokyo")
        self.quiet("2026-10-07T01:00:00+00:00", "Asia/Tokyo")                  # the 7th has begun
        self.quiet("2026-10-07T02:00:00+00:00", "Asia/Tokyo")
        self.quiet("2026-10-07T03:00:00+00:00", self.CHI)                       # still the evening of the 6th

    def test_a_cancelled_all_day_event_is_still_told(self):
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]))
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.events()
        self.assertIn("Cancelled: Anna birthday", self.run_at("2026-10-06T17:00:00+00:00", self.CHI)[0])

    def test_state_of_an_older_version(self):
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]), ("p", "Take pill", ["DTSTART:20261007T090000"]))
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        p = self.state_file()
        with open(p) as f:
            d = json.load(f)
        d["events"] = {"b|20261007T040000Z": {"start": "2026-10-07T04:00:00+00:00", "title": "Anna birthday"},
                       "p|20261007T130000Z": {"start": "2026-10-07T13:00:00+00:00", "title": "Take pill"}}
        with open(p, "w") as f:
            json.dump(d, f)
        self.quiet("2026-10-06T15:00:00+00:00", self.NY)
        self.quiet("2026-10-06T17:00:00+00:00", self.CHI)

    def test_command_rows(self):
        day = [{"title": "Rent due", "start": "2026-10-07"}, {"title": "Trip", "uid": "t", "start": "2026-10-07"},
               {"title": "Pill", "start": "2026-10-07T21:00:00"}, {"title": "Pill two", "uid": "p2", "start": "2026-10-07T21:00:00"}]
        # a command may print an ordinary meeting in local time with no offset, and an all-day event may come as local midnight
        self.command(day + [{"title": "Board call", "start": "2026-10-07T16:00:00"}, {"title": "Dentist", "uid": "d", "start": "2026-10-07T16:00:00"},
                            {"title": "Fair", "start": "2026-10-07T00:00:00-04:00", "all_day": True}])
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.command(day + [{"title": "Board call", "start": "2026-10-07T15:00:00"}, {"title": "Dentist", "uid": "d", "start": "2026-10-07T15:00:00"},
                            {"title": "Fair", "start": "2026-10-07T00:00:00-05:00", "all_day": True}])
        self.quiet("2026-10-06T17:00:00+00:00", self.CHI)
        self.command(day + [{"title": "Board call", "start": "2026-10-07T09:00:00"}, {"title": "Dentist", "uid": "d", "start": "2026-10-07T10:00:00"},
                            {"title": "Fair", "start": "2026-10-07T00:00:00-05:00", "all_day": True}])
        out, _ = self.run_at("2026-10-06T21:00:00+00:00", self.CHI)
        self.assertIn("Moved: Board call to tomorrow 09:00", out)
        self.assertIn("Moved: Dentist to tomorrow 10:00", out)
        self.assertEqual(2, out.count("Moved"), out)

    def test_a_day_already_begun_at_the_first_check_in_is_not_new(self):
        now = "2026-10-07T03:00:00+00:00"                                      # noon on the 7th in Tokyo, the evening of the 6th in Chicago
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]), ("p", "Take pill", ["DTSTART:20261007T090000"]))
        self.quiet(now, "Asia/Tokyo")
        self.quiet("2026-10-07T04:00:00+00:00", self.CHI)
        os.remove(self.state_file())
        self.command([{"title": "Rent due", "start": "2026-10-07"}, {"title": "Trip", "uid": "t", "start": "2026-10-07"},
                      {"title": "Pill", "start": "2026-10-07T09:00:00"}])
        self.quiet(now, "Asia/Tokyo")
        self.quiet("2026-10-07T04:00:00+00:00", self.CHI)

    def test_an_event_moved_to_a_time_already_begun_is_still_told(self):
        for before, after in (("2026-10-07", "2026-10-06"), ("2026-10-06T16:00:00", "2026-10-06T08:00:00")):
            self.command([{"title": "Trip", "uid": "t", "start": before}])
            self.quiet("2026-10-06T14:00:00+00:00", self.NY)
            self.command([{"title": "Trip", "uid": "t", "start": after}])
            self.assertIn("Cancelled: Trip", self.run_at("2026-10-06T15:00:00+00:00", self.NY)[0])
            os.remove(self.state_file())

    # ---- an all-day event a command prints with an offset, midnight there or not
    def test_all_day_rows_with_an_offset(self):
        for start in ("2026-10-07T00:00:00Z", "2026-10-07T00:00:00+02:00", "2026-10-06T15:00:00Z", "2026-10-07"):
            for uid in ({}, {"uid": "r"}):
                with self.subTest(start=start, uid=uid):
                    self.command([dict({"title": "Rent due", "start": start, "all_day": True}, **uid)])
                    self.quiet("2026-10-06T03:30:00+00:00", self.NY)
                    self.quiet("2026-10-06T14:00:00+00:00", self.NY)
                    self.quiet("2026-10-07T01:00:00+00:00", self.NY)           # 21:00 the evening before
                    self.quiet("2026-10-07T01:30:00+00:00", "Asia/Tokyo")
                    self.quiet("2026-10-07T02:00:00+00:00", self.CHI)
                    os.remove(self.state_file())

    def test_a_flight_of_a_whole_day(self):
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]), ("w", "Bin day", ["DTSTART;VALUE=DATE:20260901", "RRULE:FREQ=DAILY"]),
                    ("p", "Late pill", ["DTSTART:20261006T233000"]), ("f", "Walk", ["DTSTART:20260901T190000", "RRULE:FREQ=DAILY"]))
        for days in (7, 1):
            with open(self.cfg, "w") as f:
                json.dump({"calendar": {"type": "ics", "path": self.ics}, "deadlines": False, "track_days": days, "soon_minutes": 0}, f)
            for tz in ("Pacific/Kiritimati", "Pacific/Honolulu", "Pacific/Kiritimati", self.NY):
                self.quiet("2026-10-06T10:30:00+00:00", tz)                    # 00:30 on the 7th, 00:30 on the 6th
            os.remove(self.state_file())

    def test_one_event_listed_by_two_calendars(self):
        row = {"title": "Rent due", "start": "2026-10-07"}
        self.command([row, row, {"title": "Pill", "start": "2026-10-07T09:00:00"}, {"title": "Pill", "start": "2026-10-07T09:00:00"}])
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.quiet("2026-10-06T15:00:00+00:00", self.NY)
        self.quiet("2026-10-06T17:00:00+00:00", self.CHI)

    def test_two_events_that_share_an_id_or_a_start(self):
        for rows in ([{"title": "Walk", "start": "2026-10-07T00:00:00"}, {"title": "Walk", "start": "2026-10-07"}],
                     [{"title": "Fair", "uid": "f", "start": "2026-10-07"}, {"title": "Fair", "uid": "f", "start": "2026-10-08"}],
                     [{"title": "Swim", "uid": "s", "start": "2026-10-07T09:00:00Z"}, {"title": "Swim", "uid": "s", "start": "2026-10-07T11:00:00Z"}]):
            for order in (rows, rows[::-1]):
                self.command(order)
                self.quiet("2026-10-06T20:00:00+00:00", self.NY)
                self.quiet("2026-10-06T20:10:00+00:00", self.NY)
                self.command([dict(r, start="2026-10-06T23:00:00") if r["start"] == "2026-10-07T00:00:00" else r for r in order])
                self.quiet("2026-10-06T20:20:00+00:00", self.CHI)
                os.remove(self.state_file())

    def test_one_title_an_hour_apart_does_not_cross_after_a_flight(self):
        self.command([{"title": "Pill", "start": "2026-10-07T%02d:00:00" % h} for h in (7, 8, 9)])
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.quiet("2026-10-06T17:00:00+00:00", self.CHI)
        self.quiet("2026-10-06T18:00:00+00:00", self.NY)

    def test_a_day_added_after_a_flight_west_is_told(self):
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]))
        self.quiet("2026-10-07T03:00:00+00:00", "Asia/Tokyo")                  # noon on the 7th
        self.events(("b", "Anna birthday", ["DTSTART;VALUE=DATE:20261007"]), ("n", "Rent due", ["DTSTART;VALUE=DATE:20261007"]))
        out = self.run_at("2026-10-07T04:00:00+00:00", self.CHI)[0]            # 23:00 on the 6th
        self.assertIn("New: Rent due tomorrow", out)
        self.assertNotIn("Anna", out)

    def test_changes_left_out_of_the_message_come_next_time_after_a_flight(self):
        names = ["One", "Two", "Three", "Four", "Five"]
        self.events(*[(n, n, ["DTSTART;VALUE=DATE:20261007"]) for n in names + ["Same"]])
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.events(("Same", "Same", ["DTSTART;VALUE=DATE:20261007"]))
        self.notify = "true"                                                   # a delivered message, so what it told is remembered
        told = []
        for now, tz in (("2026-10-06T17:00:00+00:00", self.CHI), ("2026-10-06T18:00:00+00:00", self.NY), ("2026-10-06T19:00:00+00:00", self.CHI)):
            self.run_at(now, tz)
            with open(self.state_file()) as f:
                told.append(sorted(v["title"] for v in json.load(f)["events"].values()))
        self.assertEqual([3, 1, 1], [len(t) for t in told], told)              # Same and the two not told yet, then only Same

    # ---- the event is saved in another form (zone added, id changed), at the time it already had
    def test_the_same_time_written_another_way_is_not_a_move(self):
        forms = ["DTSTART:20261007T120000", "DTSTART;TZID=America/New_York:20261007T120000", "DTSTART:20261007T160000Z",
                 "DTSTART;TZID=America/Chicago:20261007T110000"]
        for a in forms:
            for b in forms:
                with self.subTest(a=a, b=b):
                    self.events(("l", "Lunch", [a]))
                    self.quiet("2026-10-06T17:00:00+00:00", self.NY)
                    self.events(("l", "Lunch", [b]))
                    self.quiet("2026-10-06T18:00:00+00:00", self.NY)
                    self.events(("other", "Lunch", [b]))
                    self.quiet("2026-10-06T19:00:00+00:00", self.NY)
                    os.remove(self.state_file())

    def test_same_title_twice_pairs_by_time_first(self):
        utc, floating = (["DTSTART:20261007T120000Z"], ["DTSTART:20261007T160000Z"]), (["DTSTART:20261007T080000"], ["DTSTART:20261007T120000"])
        for before, after in ((utc, floating), (floating, utc)):
            # the ids swap order too, so pairing by title alone would join the morning one to the noon one
            self.events(("a", "Walk", before[0]), ("b", "Walk", before[1]))
            self.quiet("2026-10-06T17:00:00+00:00", self.NY)
            self.events(("c", "Walk", after[1]), ("d", "Walk", after[0]))
            self.quiet("2026-10-06T18:00:00+00:00", self.NY)
            os.remove(self.state_file())

    def test_another_form_and_another_time_is_a_move(self):
        self.events(("l", "Lunch", ["DTSTART:20261007T120000"]))
        self.quiet("2026-10-06T17:00:00+00:00", self.NY)
        self.events(("l", "Lunch", ["DTSTART;TZID=America/New_York:20261007T123000"]))
        out = self.run_at("2026-10-06T18:00:00+00:00", self.NY)[0]
        self.assertIn("Moved: Lunch to tomorrow 12:30", out)
        self.assertEqual(1, out.count("Lunch"), out)

    # ---- the macOS adapter, with a fake icalBuddy that prints clock times in the Mac's own zone, as the real one does
    def ical_buddy(self, *lines, **cfg):
        fake = os.path.join(self.tmp.name, "bin"); os.makedirs(fake, exist_ok=True)
        with open(os.path.join(fake, "icalBuddy"), "w") as f:
            f.write("#!/bin/sh\ncat <<'END'\n%s\nEND\n" % "\n".join(lines))
        os.chmod(os.path.join(fake, "icalBuddy"), 0o755)
        cmd = "env PATH=%s %s %s" % (shlex.quote(fake + os.pathsep + os.environ["PATH"]), shutil.which("bash"), shlex.quote(ADAPTER))
        with open(self.cfg, "w") as f:
            json.dump(dict({"calendar": {"type": "command", "command": cmd}, "deadlines": False}, **cfg), f)

    def test_adapter_meeting_moved_to_the_same_clock_time_after_a_flight(self):
        # an hour later than before; 13:00 in Chicago is more than 24 hours off, where a source with no ids says "Cancelled"
        for clock, told in (("09:00", "Moved: Board call to tomorrow 09:00"), ("13:00", "Cancelled: Board call")):
            self.ical_buddy("@@Board call", "    2026-10-07 at %s - 14:00" % clock, "@@Rent due", "    2026-10-07")
            self.quiet("2026-10-06T14:00:00+00:00", self.NY)
            out = self.run_at("2026-10-06T17:00:00+00:00", self.CHI)[0]
            self.assertIn(told, out)
            self.assertNotIn("Rent", out)
            os.remove(self.state_file())

    def test_adapter_meeting_nobody_moved(self):
        self.ical_buddy("@@Board call", "    2026-10-07 at 13:00 - 14:00", "@@Rent due", "    2026-10-07")
        self.quiet("2026-10-06T14:00:00+00:00", self.NY)
        self.ical_buddy("@@Board call", "    2026-10-07 at 12:00 - 13:00", "@@Rent due", "    2026-10-07")
        self.quiet("2026-10-06T17:00:00+00:00", self.CHI)

    def test_adapter_time_is_the_macs_own_whatever_timezone_is_configured(self):
        self.ical_buddy("@@Board call", "    2026-10-06 at 13:00 - 14:00", timezone="America/New_York")
        self.assertIn("14:00 Board call (in 60m)", self.run_at("2026-10-06T17:00:00+00:00", self.CHI)[0])

    def test_adapter_one_unreadable_time_does_not_empty_the_calendar(self):
        self.ical_buddy("@@Odd one", "    2026-10-06 at 99:99", "@@Board call", "    2026-10-06 at 13:00 - 14:00")
        self.assertIn("13:00 Board call", self.run_at("2026-10-06T17:00:00+00:00", self.CHI)[0])


if __name__ == "__main__":
    unittest.main()
