"""Travel alone must not change what a calendar check-in announces."""
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
with patch.dict(os.environ, {"CLAUDE_PROJECT_DIR": ""}):
    import watcher

NY, CHI = "America/New_York", "America/Chicago"
BIRTHDAY = ("Anna", "DTSTART;VALUE=DATE:20261007")


class ZoneMove(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.ics = self.root / "cal.ics"
        self.cfg = {"calendar": {"type": "ics", "path": str(self.ics)}, "deadlines": False}

    def events(self, *rows, calendar=""):
        lines = ["BEGIN:VCALENDAR", "VERSION:2.0"]
        for index, (title, *props) in enumerate(rows):
            uid = f"{calendar}-{index}" if calendar else title
            lines.extend(["BEGIN:VEVENT", "UID:" + uid, "SUMMARY:" + title, *props, "END:VEVENT"])
        self.ics.write_bytes("\r\n".join(lines + ["END:VCALENDAR", ""]).encode())

    def check_in(self, when, zone):
        # Keep the real saved calendar between calls, but each check-in starts with fresh parser state.
        env = {"PATH": os.environ["PATH"], "HOME": str(self.root), "TZ": zone, "TALOS_WATCHER_NOW": when}
        messages = []

        def deliver(message):
            messages.append(message)
            return True

        try:
            with patch.dict(os.environ, env, clear=True), patch.multiple(
                watcher, ROOT=str(self.root), STATE_DIR=str(self.root), ICS_READ=[], UNREADABLE=set(), WARNINGS=[],
                load_config=lambda: (self.cfg, ""), deliver=deliver,
            ):
                time.tzset()
                self.assertEqual(watcher.main(["--job", "am"]), 0)
                return "\n".join(messages)
        finally:
            time.tzset()

    def test_only_the_changed_clock_time_moves(self):
        walk = ("Walk", "DTSTART:20260901T190000", "RRULE:FREQ=DAILY")
        self.events(BIRTHDAY, walk, ("Pill", "DTSTART:20261007T090000"))
        self.assertEqual(self.check_in("2026-10-06T14:00:00Z", NY), "")
        # 08:00 in Chicago is the old instant, but the floating reminder moved an hour.
        self.events(BIRTHDAY, walk, ("Pill", "DTSTART:20261007T080000"))
        msg = self.check_in("2026-10-06T17:00:00Z", CHI)
        self.assertEqual(msg.count("Pill"), 1, msg)
        self.assertIn("08:00", msg)
        self.assertNotIn("Anna", msg)
        self.assertNotIn("Walk", msg)

    def test_a_day_added_after_a_flight_west_is_told(self):
        self.events(BIRTHDAY)
        self.assertEqual(self.check_in("2026-10-07T03:00:00Z", "Asia/Tokyo"), "")
        self.events(BIRTHDAY, ("Rent", "DTSTART;VALUE=DATE:20261007"))
        msg = self.check_in("2026-10-07T04:00:00Z", CHI)
        self.assertIn("Rent", msg)
        self.assertNotIn("Anna", msg)

    def test_same_title_twice_pairs_by_time_first(self):
        self.events(("Walk", "DTSTART:20261007T120000Z"), ("Walk", "DTSTART:20261007T160000Z"), calendar="old")
        self.assertEqual(self.check_in("2026-10-06T17:00:00Z", NY), "")
        self.events(("Walk", "DTSTART:20261007T120000"), ("Walk", "DTSTART:20261007T080000"), calendar="new")
        self.assertEqual(self.check_in("2026-10-06T18:00:00Z", NY), "")

    def test_changes_left_out_of_the_message_come_next_time_after_a_flight(self):
        cancelled = ["Lunch", "Trip", "Fair", "Dentist"]
        self.events(BIRTHDAY, *((name, "DTSTART;VALUE=DATE:20261007") for name in cancelled))
        self.assertEqual(self.check_in("2026-10-06T14:00:00Z", NY), "")
        self.events(BIRTHDAY)
        first = self.check_in("2026-10-06T17:00:00Z", CHI)
        second = self.check_in("2026-10-06T18:00:00Z", NY)
        self.assertTrue(first and second)
        messages = first + second
        for name in cancelled:
            self.assertEqual(messages.count(name), 1, messages)
        self.assertNotIn("Anna", messages)
        self.assertEqual(self.check_in("2026-10-06T19:00:00Z", CHI), "")

    def test_command_keeps_both_occurrences_and_the_local_date(self):
        rows = [{"uid": "s", "title": "Swim", "start": "2026-10-07T09:00:00Z"},
                {"uid": "s", "title": "Swim", "start": "2026-10-07T11:00:00Z"},
                {"title": "Rent", "start": "2026-10-07T00:00:00+02:00", "all_day": True}]
        self.cfg["calendar"] = {"type": "command", "command": "calendar"}
        with patch.object(watcher.subprocess, "run") as command:
            command.return_value.returncode = 0
            command.return_value.stdout = json.dumps(rows)
            self.assertEqual(self.check_in("2026-10-06T20:00:00Z", NY), "")
            self.assertEqual(self.check_in("2026-10-06T20:20:00Z", CHI), "")
            command.return_value.stdout = json.dumps(rows[:2])
            self.assertIn("Rent", self.check_in("2026-10-06T21:00:00Z", CHI))
            # Both swims now fall in the reminder window, even though they share a UID.
            reminders = self.check_in("2026-10-07T08:45:00Z", CHI)
            self.assertIn("04:00 Swim", reminders)
            self.assertIn("06:00 Swim", reminders)

    def test_mac_adapter_distinguishes_a_move_from_a_change_of_zone(self):
        buddy = self.root / "icalBuddy"
        adapter = SCRIPTS / "watcher-adapters" / "macos-calendar.sh"
        path = str(self.root) + os.pathsep + os.environ["PATH"]
        cmd = shlex.join(["env", "PATH=" + path, "bash", str(adapter)])
        self.cfg["calendar"] = {"type": "command", "command": cmd}

        def meetings(lunch):
            buddy.write_text("#!/bin/sh\ncat <<'END'\n@@Unreadable\n    2026-10-07 at 99:99\n"
                             "@@Board call\n    2026-10-07 at 09:00\n"
                             "@@Lunch\n    2026-10-07 at %s\nEND\n" % lunch)
            buddy.chmod(0o755)

        meetings("13:00")
        self.assertEqual(self.check_in("2026-10-06T14:00:00Z", NY), "")
        meetings("12:00")
        msg = self.check_in("2026-10-06T17:00:00Z", CHI)
        self.assertIn("Board call", msg)
        self.assertIn("09:00", msg)
        self.assertNotIn("Lunch", msg)


class OpenRows(unittest.TestCase):
    def test_both_scripts_judge_a_row_alike(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("state_sweep", SCRIPTS / "state-sweep.py")
        sweep = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sweep)
        for row, done in (("Taxes done by 2026-04-15", False), ("Report done by Friday", False), ("Not yet done", False),
                          ("Taxes done by 15.04.2026", False), ("Taxes done by May", False), ("Taxes done by the 2026-04-15", False),
                          ("Taxes done by next Friday", False), ("Taxes done by Anna", True), ("Taxes done", True)):
            self.assertEqual(sweep.finished(row, "BLOCKERS"), done, row)
            self.assertEqual(bool(watcher.DONE_ROW.search(watcher.NOT_FINISHED.sub(" ", row))), done, row)
        self.assertFalse(sweep.finished("Lease done by EOD 2027-01-05", "HARD DATES"))


class ListsAcrossBlankLines(unittest.TestCase):
    def test_numbered_list_keeps_going_and_separate_lists_stay_apart(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("md2html", SCRIPTS / "md2html.py")
        md = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(md)
        html = md.convert("1. a\n\n2. b\n\n3. c\n\n- x\n\nText\n\n1. d")[0]
        self.assertEqual(html.count("<ol>"), 2)
        self.assertEqual(html.count("<ul>"), 1)


if __name__ == "__main__":
    unittest.main()
