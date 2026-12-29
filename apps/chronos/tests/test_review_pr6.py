#!/usr/bin/env python3
"""Review fixes for the `times` / `meta` change: named days in the API `when`, meta shown before it is approved, a time<->times switch on the
session path, Run now on a job whose slot stalled, and pruning of per-slot reports and logs. Real CLI, fixed clock (CHRONOS_NOW)."""
import datetime
import json
import os
import subprocess
import sys
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403
from test_times import Base, hb, hl, MON, K, RID, claim_req  # noqa: E402,F401


class NamedDaysRoundTrip(Base):
    jobs = []

    def test_validate_then_apply_a_times_job_on_named_days(self):
        ch = create_change("named", when={"type": "times", "days": ["mon", "wed"], "times": ["09:45", "12:15"]}, runner="headless")
        v = validated(self.e, ch)
        self.assertTrue(v["ok"], v)
        self.assertEqual(v["normalized"]["draft"]["when"], {"type": "times", "days": ["mon", "wed"], "times": ["09:45", "12:15"]})
        out, _ = api(self.e, ["apply"], {"change": v["normalized"], "expected_etag": v["expected_etag"]})
        self.assertTrue(out["ok"], out)
        s = sched(self.e, "named")
        self.assertEqual(s["when"], {"type": "times", "days": ["mon", "wed"], "times": ["09:45", "12:15"]})
        self.assertEqual(json.load(open(self.e.cfg["jobs_file"]))[0]["days"], "mon,wed")

    def test_the_snapshot_of_a_hand_written_mon_wed_job_says_names_and_feeds_back_into_validate(self):
        self.e.set_jobs([hl(id="hand", days="mon,wed", times=["09:45", "12:15"])])
        s = sched(self.e, "hand")
        self.assertEqual(s["when"]["days"], ["mon", "wed"])
        v = validated(self.e, create_change("copy", when=s["when"], runner="headless"))
        self.assertTrue(v["ok"], v)
        out, _ = api(self.e, ["apply"], {"change": v["normalized"], "expected_etag": v["expected_etag"]})
        self.assertTrue(out["ok"], out)

    def test_daily_and_weekdays_are_still_words_and_monthdays_still_numbers(self):
        sys.path.insert(0, os.path.join(ROOT, "lib"))
        for days in ("daily", "weekdays"):
            self.assertEqual(C.when_obj({"enabled": True, "days": days, "times": ["09:00"], "time": "09:00"})["days"], days)
        self.assertEqual(C.when_obj({"enabled": True, "days": "dom:1,15", "time": "09:00"}), {"type": "monthdays", "days": [1, 15], "time": "09:00"})


class SwitchTimesToPlainOnTheSessionPath(Base):
    """A session job ran its 09:45 slot, then was edited to a plain 09:45 the same day: the day must not run again."""
    jobs = [hb()]

    def switch(self):
        self.e.touch(self.st, "ran-hb-" + K[0])
        self.e.set_jobs([job("hb", time="09:45", days="weekdays", catchup_min=1440, in_session=True, headless=False)])

    def test_it_is_not_offered_to_the_session(self):
        self.switch()
        out, _ = api(self.e, ["due", "--for", "session"], now=MON + "T10:00")
        self.assertEqual(out["due"], [])

    def test_it_cannot_be_claimed_by_the_session(self):
        self.switch()
        self.assertEqual(self.claim(RID[0], MON, MON + "T10:00"), {"ok": False, "reason": "already_done"})
        self.assertFalse(os.path.isdir(self.p("claim-hb-" + MON)))

    def test_the_day_reads_as_ran(self):
        self.switch()
        self.assertEqual(sched(self.e, "hb", now=MON + "T10:00")["today"], "ran")

    def test_a_plain_session_job_with_no_slot_marker_is_still_offered(self):
        self.e.set_jobs([job("hb", time="09:45", days="weekdays", catchup_min=1440, in_session=True, headless=False)])
        out, _ = api(self.e, ["due", "--for", "session"], now=MON + "T10:00")
        self.assertEqual([d["ds"] for d in out["due"]], [MON])

    def test_run_now_is_not_blocked_by_the_slot_that_ran(self):
        self.switch()
        self.assertEqual(self.claim(RID[0], None, MON + "T10:00", manual=True)["ok"], True)


class RunNowDoesNotReopenAStalledSlot(Base):
    jobs = [hb(times=["09:45", "12:15"], catchup_min=60, in_session=True, headless=True)]
    STALLED = "stalled-hb-" + MON + "T1215"

    def due_at(self, now):
        return self.e.due(now)[1]

    def test_a_session_run_now_then_the_tick_does_not_run_the_slot_again(self):
        self.e.touch(self.st, self.STALLED)
        self.assertEqual(self.claim(RID[0], None, MON + "T12:40", manual=True)["ok"], True)
        self.assertTrue(os.path.exists(self.p(self.STALLED)))                    # not cleared at claim time: the run may still fail
        self.assertEqual(self.finish(RID[0], MON + "T12:42"), {"ok": True})
        self.assertEqual(self.due_at(MON + "T12:45"), [])                        # the slot is satisfied by the Run now
        self.assertEqual(self.cli("claim", "hb", MON + "T1215", CHRONOS_NOW=MON + "T12:45").stdout.strip(), "ALREADY_DONE")
        codes = [i["code"] for i in api(self.e, ["health"], now=MON + "T12:46")[0]["issues"] if i["schedule_id"] == "hb"]
        self.assertNotIn("launch_stalled", codes)

    def test_a_failed_run_now_leaves_the_stall_in_place(self):
        self.e.touch(self.st, self.STALLED)
        self.claim(RID[0], None, MON + "T12:40", manual=True)
        self.finish(RID[0], MON + "T12:42", status="failed")
        self.assertTrue(os.path.exists(self.p(self.STALLED)))
        self.assertEqual(self.due_at(MON + "T12:45"), [])

    def test_a_slot_whose_window_is_over_is_just_cleared(self):
        self.e.touch(self.st, "stalled-hb-" + MON + "T0945")
        self.claim(RID[0], None, MON + "T12:40", manual=True)
        self.finish(RID[0], MON + "T12:42")
        self.assertFalse(os.path.exists(self.p("stalled-hb-" + MON + "T0945")))
        self.assertFalse(os.path.exists(self.p("ran-hb-" + MON + "T0945")))      # nothing is recorded as run for a slot that never could

    def test_a_headless_run_now_through_the_cli_does_the_same(self):
        self.e.touch(self.st, self.STALLED)
        r = self.cli("run", "hb", CHRONOS_NOW=MON + "T12:40", FAKE_MODE="ok")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.e.wait_for(lambda: os.path.exists(self.p("ran-hb-" + MON + "T1240")))
        self.e.wait_for(lambda: not os.path.exists(self.p("claim-hb-" + MON + "T1240")))      # the run is over: a live claim would hold the slot back by itself
        self.assertFalse(os.path.exists(self.p(self.STALLED)))
        self.assertEqual(self.due_at(MON + "T12:45"), [])


class ReadsNeverSweepAClaim(Base):
    """A session claim has no pid, so it looks stale once it is older than stale_claim_min (45 minutes). Only `claim` of the SAME key may sweep it
    (as on 0.3.1). A read (`due`, `due --dry`, `api due --for session`, `api snapshot`) deletes nothing and offers nothing behind a claim."""
    jobs = [hb(times=["09:45", "10:30"], catchup_min=60, in_session=True, headless=True)]
    LATE = MON + "T10:41"                                                   # 56 minutes after the claim

    def start(self):
        self.assertTrue(self.claim(RID[0], MON + "T0945", MON + "T09:50")["ok"])
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + MON + "T0945")))

    def still_there(self):
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + MON + "T0945")), "a read swept the claim")
        self.assertTrue(os.path.exists(self.p("claim-hb-" + MON + "T0945.owner.json")))

    def test_the_headless_due_and_its_dry_run_keep_the_claim_and_print_no_second_slot(self):
        self.start()
        for argv in (["due"], ["due", "--dry"]):
            r = self.cli(*argv, CHRONOS_NOW=self.LATE, TZ=NY)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertNotIn("T1030", r.stdout)
            self.assertEqual(r.stdout.strip(), "")
            self.still_there()

    def test_snapshot_and_the_session_due_list_keep_the_claim(self):
        self.start()
        out, _ = api(self.e, ["due", "--for", "session"], now=self.LATE)
        self.assertEqual(out["due"], [])
        self.still_there()
        s = sched(self.e, "hb", now=self.LATE)
        self.assertEqual(s["today"], "running")
        self.still_there()
        api(self.e, ["snapshot"], now=self.LATE)
        self.still_there()



class AClaimStillSweepsItsOwnStaleKey(Base):
    jobs = [hb(times=["09:45", "12:15"])]

    def test_a_claim_of_the_same_key_sweeps_its_own_stale_claim(self):
        self.assertTrue(self.claim(RID[0], K[0], MON + "T09:50")["ok"])
        self.assertTrue(self.claim(RID[1], K[0], MON + "T10:41")["ok"])               # exactly as on 0.3.1: the dead claim of the same key is replaced
        self.assertEqual(json.load(open(self.p("claim-hb-%s.owner.json" % K[0])))["run_id"], RID[1])


class ADeadHeadlessClaimDoesNotBlockLaterSlots(Base):
    """A headless claim records its pid. If that pid is dead the run crashed: it no longer blocks (reads included) and any `claim` may sweep it.
    A live pid blocks. A session claim has no pid and keeps blocking (never swept by reads or by another key)."""
    jobs = [hb(times=["09:45", "12:15"], in_session=True, headless=True)]
    LATER = MON + "T12:30"                                                  # past the 10 minute session grace of the 12:15 slot

    def dead_pid(self):
        pr = subprocess.Popen([sys.executable, "-c", "pass"])
        pr.wait()
        return pr.pid

    def headless_claim(self, pid):
        os.makedirs(self.p("claim-hb-" + K[0]))
        with open(self.p("claim-hb-%s.owner.json" % K[0]), "w") as fh:
            json.dump({"run_id": RID[0], "id": "hb", "ds": K[0], "runner": "headless", "claimed_at": MON + "T09:50:00-04:00",
                       "manual": False, "trigger": "clock", "pid": pid}, fh)

    def due(self):
        r = self.cli("due", CHRONOS_NOW=self.LATER, TZ=NY)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_a_dead_pid_claim_does_not_block_the_next_slot_and_only_a_claim_removes_it(self):
        self.headless_claim(self.dead_pid())
        self.assertEqual(self.due(), "hb|" + K[1])
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + K[0])), "a read removed the claim")
        out, _ = api(self.e, ["due", "--for", "session"], now=self.LATER)
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + K[0])))
        self.assertEqual(self.cli("claim", "hb", K[1], CHRONOS_NOW=self.LATER, TZ=NY).stdout.strip(), "CLAIMED")
        self.assertFalse(os.path.isdir(self.p("claim-hb-" + K[0])), "the claim did not sweep the dead run's claim")
        self.assertFalse(os.path.exists(self.p("claim-hb-%s.owner.json" % K[0])))

    def test_a_dead_pid_claim_does_not_block_the_api_claim_either(self):
        self.headless_claim(self.dead_pid())
        self.assertTrue(self.claim(RID[1], K[1], self.LATER)["ok"])
        self.assertFalse(os.path.isdir(self.p("claim-hb-" + K[0])))

    def test_a_live_pid_still_blocks(self):
        self.headless_claim(os.getpid())
        self.assertEqual(self.due(), "")
        self.assertEqual(self.cli("claim", "hb", K[1], CHRONOS_NOW=self.LATER, TZ=NY).stdout.strip(), "RUNNING_ELSEWHERE")
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + K[0])))

    def test_a_session_claim_without_a_pid_still_blocks_and_is_not_swept_by_another_key(self):
        self.assertTrue(self.claim(RID[0], K[0], MON + "T09:50")["ok"])
        self.assertEqual(self.due(), "")
        self.assertEqual(self.cli("claim", "hb", K[1], CHRONOS_NOW=self.LATER, TZ=NY).stdout.strip(), "RUNNING_ELSEWHERE")
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + K[0])))


class ALiveRunIsJudgedByItsProcessIdentityNotItsLocalStartText(Base):
    """A run's owner file is written by whoever started it (the app's Run now, a tick) and read by whoever ticks next. The start text `ps` prints
    follows the caller's time zone and language, so it must not decide whether the run is alive: the process identity (the same for every
    reader) does. Past the stale age, a live run keeps its claim, a recycled pid and a dead pid lose it, and an old owner file still works."""
    jobs = [hb(times=["09:45", "12:15"], in_session=True, headless=True)]
    OPENED = MON + "T13:50:00+00:00"                                        # explicit offsets: the run's age is the same for a reader in any zone
    LATER = MON + "T14:41:00+00:00"                                                  # past the stale age (45 min) of the 09:45 claim made at 09:50; the same key, which is the one that sweeps by age

    def setUp(self):
        super().setUp()
        self.kids = []

    def tearDown(self):
        for k in self.kids:
            k.kill()
            k.wait()
        super().tearDown()

    def live_pid(self):
        k = subprocess.Popen(["sleep", "600"])
        self.kids.append(k)
        return k.pid

    def open_runlog(self, pid, **env):
        os.makedirs(self.p("claim-hb-" + K[0]))
        r = self.cli("runlog", "open", "--id", "hb", "--ds", K[0], "--pid", str(pid), CHRONOS_NOW=self.OPENED, **env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return self.p("claim-hb-%s.owner.json" % K[0])

    def event_open(self, pid, tz, ds):
        """A live event run's claim and owner file as the run script writes them, in time zone `tz`. -> owner path."""
        cp = self.p("claim-hb-%s-0123456789" % ds)
        os.makedirs(cp)
        r = self.cli("runlog", "open", "--id", "hb", "--ds", ds, "--trigger-kind", "event", "--hash", "0123456789", "--pid", str(pid),
                     CHRONOS_NOW=self.OPENED, TZ=tz)
        self.assertEqual(r.returncode, 0, r.stderr)
        return cp + ".owner.json"

    def reader_day(self, tz):
        return self.at_zone(self.LATER, tz).strftime("%Y-%m-%d")

    def at_zone(self, iso, tz):
        import zoneinfo
        return datetime.datetime.fromisoformat(iso).astimezone(zoneinfo.ZoneInfo(tz))

    def claim_event_later(self, ds, **env):
        return self.cli("claim-event", "hb", "0123456789", CHRONOS_NOW=self.LATER, **env).stdout.strip()

    def claim_later(self, **env):
        return self.cli("claim", "hb", K[0], CHRONOS_NOW=self.LATER, **env).stdout.strip()

    def test_the_run_is_older_than_the_stale_age_for_every_reader(self):
        age = (datetime.datetime.fromisoformat(self.LATER) - datetime.datetime.fromisoformat(self.OPENED)).total_seconds() / 60
        self.assertGreater(age, self.e.cfg["stale_claim_min"])
        owner = self.open_runlog(self.live_pid(), TZ="America/New_York")
        self.assertEqual(json.load(open(owner))["claimed_at"], "2026-10-05T09:50:00-04:00")      # the same instant as OPENED

    def test_a_run_opened_in_one_time_zone_is_still_alive_to_a_reader_in_another(self):
        pid = self.live_pid()
        for opened, reader in (("America/New_York", "Europe/Berlin"), ("Pacific/Auckland", "UTC"), ("Asia/Tokyo", "America/Chicago"),
                               ("UTC", "Pacific/Auckland"), ("Europe/Berlin", "America/New_York")):
            with self.subTest(opened=opened, reader=reader):
                ds = self.reader_day(reader)                          # the reader's own date for the claim name; the run's age is the same for all
                C.remove_claim(self.p("claim-hb-%s-0123456789" % ds))
                owner = self.event_open(pid, opened, ds)
                self.assertEqual(self.claim_event_later(ds, TZ=reader), "RUNNING_ELSEWHERE")
                self.assertTrue(os.path.exists(owner), "the live run's owner file was removed")

    @unittest.skipUnless("de_DE" in subprocess.run(["locale", "-a"], capture_output=True, text=True).stdout, "no de_DE locale on this host")
    def test_a_run_opened_in_another_language_is_still_alive(self):
        ds = self.reader_day("UTC")
        pid = self.live_pid()
        cp = self.p("claim-hb-%s-0123456789" % ds)
        os.makedirs(cp)
        r = self.cli("runlog", "open", "--id", "hb", "--ds", ds, "--trigger-kind", "event", "--hash", "0123456789", "--pid", str(pid),
                     CHRONOS_NOW=self.OPENED, TZ="UTC", LANG="de_DE.UTF-8", LC_ALL="de_DE.UTF-8")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.claim_event_later(ds, TZ="UTC", LANG="C", LC_ALL="C"), "RUNNING_ELSEWHERE")
        self.assertTrue(os.path.exists(cp + ".owner.json"))

    def test_a_recycled_pid_loses_the_claim_after_the_stale_age(self):
        owner = self.open_runlog(self.live_pid(), TZ="America/New_York")
        d = json.load(open(owner))
        self.assertTrue(d.get("pid_id"), d)
        d["pid_id"] = "another-boot:1"
        json.dump(d, open(owner, "w"))
        self.assertEqual(self.claim_later(TZ="America/New_York"), "CLAIMED")
        self.assertFalse(os.path.exists(owner), "the recycled pid's owner file was left behind")

    def test_a_dead_pid_loses_the_claim_after_the_stale_age(self):
        pr = subprocess.Popen([sys.executable, "-c", "pass"])
        pr.wait()
        os.makedirs(self.p("claim-hb-" + K[0]))
        with open(self.p("claim-hb-%s.owner.json" % K[0]), "w") as fh:
            json.dump({"run_id": RID[0], "id": "hb", "ds": K[0], "runner": "headless", "claimed_at": MON + "T09:50:00-04:00", "manual": False,
                       "trigger": "clock", "pid": pr.pid, "pid_start": "Mon Oct  5 09:49:00 2026", "pid_id": "x:1"}, fh)
        self.assertEqual(self.claim_later(TZ="America/New_York"), "CLAIMED")

    def test_an_old_owner_file_with_a_start_text_and_no_identity_is_judged_as_before(self):
        pid = self.live_pid()
        owner = self.open_runlog(pid, TZ="America/New_York")
        d = json.load(open(owner))
        d.pop("pid_id")
        json.dump(d, open(owner, "w"))
        self.assertEqual(self.claim_later(TZ="America/New_York"), "RUNNING_ELSEWHERE")           # same reader settings: the text matches, so it is alive
        d["pid_start"] = "Thu Jan  1 00:00:00 1970"
        json.dump(d, open(owner, "w"))
        self.assertEqual(self.claim_later(TZ="America/New_York"), "CLAIMED")                      # the text differs: another process, swept

    def test_the_ticks_own_same_slot_claim_keeps_a_live_run_started_in_another_zone(self):
        """The issue's entry point: `claim` of the slot that is held reaches the sweep by age while the slot is still due in the reader's zone."""
        later = MON + "T15:41:00+00:00"                                       # 10:41 in Chicago: 111 minutes after the run started
        age = (datetime.datetime.fromisoformat(later) - datetime.datetime.fromisoformat(self.OPENED)).total_seconds() / 60
        self.assertGreater(age, self.e.cfg["stale_claim_min"])
        owner = self.open_runlog(self.live_pid(), TZ="America/New_York")
        r = self.cli("claim", "hb", K[0], CHRONOS_NOW=later, TZ="America/Chicago")
        self.assertEqual(r.stdout.strip(), "RUNNING_ELSEWHERE", r.stderr)
        self.assertTrue(os.path.exists(owner), "the live run's owner file was removed")

    def test_a_live_pid_with_another_identity_is_not_alive_whatever_its_start_text_says(self):
        pid = self.live_pid()
        owner = self.open_runlog(pid, TZ="America/New_York")
        own = json.load(open(owner))
        self.assertTrue(C.owner_alive(own))
        own["pid_id"] = "another-boot:1"                    # the start text still matches the live process: only the identity says it is another
        own["pid_start"] = C.proc_start(pid)               # as an owner file from this reader's own zone would say
        self.assertFalse(C.owner_alive(own))
        own["claimed_at"] = "2026-10-05T00:00:00+00:00"       # more than a day before `at` in any zone
        json.dump(own, open(owner, "w"))
        self.assertTrue(C.claim_stale(self.e.cfg, self.p("claim-hb-" + K[0]), datetime.datetime(2026, 10, 6, 12, 0)))

    def test_an_event_claim_of_a_recycled_pid_is_swept_by_the_event_claim(self):
        pid = self.live_pid()
        ds = self.reader_day("Europe/Berlin")
        owner = self.event_open(pid, "America/New_York", ds)
        d = json.load(open(owner))
        d["pid_id"] = "another-boot:1"
        d["pid_start"] = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True,
                                        env=dict(os.environ, TZ="Europe/Berlin")).stdout.strip()   # the text the reader itself would print: it matches
        json.dump(d, open(owner, "w"))
        self.assertEqual(self.claim_event_later(ds, TZ="Europe/Berlin"), "CLAIMED")

    def test_an_unreadable_current_identity_falls_back_to_the_start_text(self):
        pid = self.live_pid()
        owner = self.open_runlog(pid)
        own = json.load(open(owner))
        real = C.proc_identity
        C.proc_identity = lambda _pid: ""
        try:
            self.assertTrue(C.owner_alive(own))
            own["pid_start"] = "Thu Jan  1 00:00:00 1970"
            self.assertFalse(C.owner_alive(own), "an unreadable identity must not keep a claim with nothing else to check")
        finally:
            C.proc_identity = real


class ADayOldSessionClaimStopsBlockingOtherSlots(Base):
    """#1605: a session that dies holding one slot's claim must not stop the job for good. After a day the claim no longer blocks OTHER keys. It is
    never removed: the run that owns it can still finish it."""
    jobs = [hb(times=["09:45", "17:15"], catchup_min=180, in_session=True, headless=True)]
    TUE = "2026-10-06"
    NEXT = TUE + "T09:56"                                                   # 24 hours 6 minutes after the claim

    def setUp(self):
        super().setUp()
        self.assertTrue(self.claim(RID[0], K[0], MON + "T09:50")["ok"])      # then the session dies: no finish, no release

    def due(self, at):
        r = self.cli("due", CHRONOS_NOW=at, TZ=NY)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def kept(self):
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + K[0])), "the dead session's claim was removed")
        self.assertEqual(json.load(open(self.p("claim-hb-%s.owner.json" % K[0])))["run_id"], RID[0])

    def test_the_next_days_slot_is_due_offered_and_claimable(self):
        ds = self.TUE + "T0945"
        self.assertEqual(self.due(self.NEXT), "hb|" + ds)
        out, _ = api(self.e, ["due", "--for", "session"], now=self.NEXT)
        self.assertEqual([d["ds"] for d in out["due"]], [ds])
        self.assertTrue(self.claim(RID[1], ds, self.NEXT)["ok"])
        self.kept()

    def test_the_cli_claim_takes_the_next_slot(self):
        self.assertEqual(self.cli("claim", "hb", self.TUE + "T0945", CHRONOS_NOW=self.NEXT, TZ=NY).stdout.strip(), "CLAIMED")
        self.kept()

    def test_the_snapshot_stops_saying_running_and_run_now_is_accepted(self):
        s = sched(self.e, "hb", now=self.NEXT)
        self.assertEqual((s["today"], s["ds"]), ("waiting", self.TUE + "T0945"))
        self.assertTrue(self.claim(RID[1], None, "2026-10-12T12:00", manual=True)["ok"])
        self.kept()

    def test_the_owner_can_still_finish_after_another_slot_was_claimed(self):
        ds = self.TUE + "T0945"
        self.assertTrue(self.claim(RID[1], ds, self.NEXT)["ok"])
        self.assertEqual(self.finish(RID[0], self.TUE + "T09:57"), {"ok": True})
        self.assertTrue(os.path.exists(self.p("ran-hb-" + K[0])))
        self.assertTrue(os.path.isdir(self.p("claim-hb-" + ds)), "the late finish released the newer run's claim")

    def test_under_a_day_old_it_still_blocks(self):
        self.assertEqual(self.claim(RID[1], None, self.TUE + "T09:45", manual=True)["reason"], "running_elsewhere")      # 23 h 55 m


class RunNowSettlesOnlyTheNewestStartedSlot(Base):
    """settle_run_now marks as ran only the newest slot that had started when the Run now was claimed (same day, window open); other stalled slots are only cleared."""
    jobs = [hb()]                                                           # 09:45 12:15 14:45 17:15, windows stay open all day

    def run_now(self, at, done):
        self.assertTrue(self.claim(RID[0], None, at, manual=True)["ok"])
        self.assertEqual(self.finish(RID[0], done), {"ok": True})

    def test_an_older_stalled_slot_is_cleared_not_marked_ran(self):
        self.e.touch(self.st, "stalled-hb-" + K[0])
        self.run_now(MON + "T12:40", MON + "T12:42")                         # 12:15 is the newest started slot, and it did not stall
        self.assertFalse(os.path.exists(self.p("stalled-hb-" + K[0])))
        self.assertFalse(os.path.exists(self.p("ran-hb-" + K[0])))

    def test_the_newest_started_slot_when_stalled_is_marked_ran_and_the_older_one_only_cleared(self):
        self.e.touch(self.st, "stalled-hb-" + K[0])
        self.e.touch(self.st, "stalled-hb-" + K[1])
        self.run_now(MON + "T12:40", MON + "T12:42")
        self.assertTrue(os.path.exists(self.p("ran-hb-" + K[1])))
        self.assertFalse(os.path.exists(self.p("ran-hb-" + K[0])))
        self.assertFalse(os.path.exists(self.p("stalled-hb-" + K[0])))
        self.assertFalse(os.path.exists(self.p("stalled-hb-" + K[1])))

    def test_a_slot_that_starts_after_the_run_now_was_claimed_is_not_marked(self):
        self.e.touch(self.st, "stalled-hb-" + K[1])
        self.run_now(MON + "T12:10", MON + "T12:20")                         # claimed before 12:15, finished after it
        self.assertFalse(os.path.exists(self.p("ran-hb-" + K[1])))

    def test_mondays_late_stall_is_cleared_but_never_marked_by_a_tuesday_run_now(self):
        tue = "2026-10-06"
        self.e.touch(self.st, "stalled-hb-" + K[3])                          # Monday 17:15
        self.run_now(tue + "T09:00", tue + "T09:05")                         # before Tuesday's first slot: Monday 17:15 is the newest started slot
        self.assertFalse(os.path.exists(self.p("stalled-hb-" + K[3])))
        self.assertFalse(os.path.exists(self.p("ran-hb-" + K[3])), "yesterday's slot was marked ran")


class ARunNowIsRecognisedByItsOwnerFile(Base):
    """settle is keyed on the owner file's trigger == run_now, not on the key being 'not a current slot'."""
    jobs = [hb(times=["09:45", "12:15"], catchup_min=60, in_session=True, headless=True)]

    def notice(self, ds, trigger):
        self.e.touch(self.st, "stalled-hb-" + MON + "T1215")
        with open(self.p("claim-hb-%s.owner.json" % ds), "w") as fh:
            json.dump({"run_id": RID[0], "id": "hb", "ds": ds, "runner": "headless", "claimed_at": MON + "T12:40:00-04:00",
                       "manual": trigger == "run_now", "trigger": trigger}, fh)
        r = self.cli("notice", "hb", ds, "/dev/null", "/dev/null", "ok", CHRONOS_NOW=MON + "T12:42", TZ=NY)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_a_clock_run_under_a_key_that_is_no_current_slot_settles_nothing(self):
        self.notice(MON + "T1337", "clock")
        self.assertTrue(os.path.exists(self.p("stalled-hb-" + MON + "T1215")))

    def test_a_run_now_settles(self):
        self.notice(MON + "T1337", "run_now")
        self.assertFalse(os.path.exists(self.p("stalled-hb-" + MON + "T1215")))
        self.assertTrue(os.path.exists(self.p("ran-hb-" + MON + "T1215")))

    def test_without_an_owner_file_nothing_is_settled(self):
        self.e.touch(self.st, "stalled-hb-" + MON + "T1215")
        self.cli("notice", "hb", MON + "T1337", "/dev/null", "/dev/null", "ok", CHRONOS_NOW=MON + "T12:42", TZ=NY)
        self.assertTrue(os.path.exists(self.p("stalled-hb-" + MON + "T1215")))


class PruneReportsAndLogs(Base):
    jobs = [hl()]

    def test_old_slot_reports_and_logs_go_and_the_latest_per_job_stays(self):
        rep, logs = self.e.cfg["reports_dir"], self.e.cfg["logs_dir"]
        ulid = "r_" + "0" * 25 + "1"
        old = ["hb-2026-09-20T0945.md", "hb-2026-09-20T0945-%s.md" % ulid, "hb-2026-09-20T0945-%s.late.md" % ulid, "hb-2026-09-21T1215.md"]
        new = ["hb-2026-09-22T1215.md"]                                            # old too, but the latest report of hb: kept
        plain = ["hb-2026-09-01.md", "hb-2026-09-01-abcdef12.md", "other-2026-10-11T0900.md"]
        oldlogs = ["hb-2026-09-20T0945-0950.log", "hb-2026-09-21T1215-1220.log"]
        newlogs = ["hb-2026-09-22T1215-1220.log"]
        plainlogs = ["hb-2026-09-01-0900.log", "chronos.log", "hb-2026-09-01-0900-abcdef12.log"]
        for n in old + new + plain:
            self.e.touch(rep, n)
        for n in oldlogs + newlogs + plainlogs:
            self.e.touch(logs, n)
        r = self.cli("prune", CHRONOS_NOW="2026-10-12T09:00")
        self.assertEqual(r.returncode, 0, r.stderr)
        left = lambda d, ns: [n for n in ns if os.path.exists(os.path.join(d, n))]
        self.assertEqual(left(rep, old), [], "old per-slot reports remain")
        self.assertEqual(left(logs, oldlogs), [], "old per-slot logs remain")
        self.assertEqual(left(rep, new + plain), new + plain)
        self.assertEqual(left(logs, newlogs + plainlogs), newlogs + plainlogs)

    def test_a_recent_slot_report_is_kept_and_the_old_ones_of_that_job_still_go(self):
        rep = self.e.cfg["reports_dir"]
        for n in ("hb-2026-09-20T0945.md", "hb-2026-10-10T0945.md"):
            self.e.touch(rep, n)
        self.cli("prune", CHRONOS_NOW="2026-10-12T09:00")
        self.assertFalse(os.path.exists(os.path.join(rep, "hb-2026-09-20T0945.md")))
        self.assertTrue(os.path.exists(os.path.join(rep, "hb-2026-10-10T0945.md")))

    def test_the_only_report_of_a_job_is_never_pruned(self):
        rep = self.e.cfg["reports_dir"]
        self.e.touch(rep, "hb-2026-08-01T0945.md")
        self.cli("prune", CHRONOS_NOW="2026-10-12T09:00")
        self.assertTrue(os.path.exists(os.path.join(rep, "hb-2026-08-01T0945.md")))


class TheUiShowsMetaItApproves(Base):
    jobs = [hl(meta={"sources": ["<script>alert(1)</script>", "inbox"]})]
    cfg = {"session_runner": "talos", "approval_required": True}

    def setUp(self):
        Base.setUp(self)
        self.ui = UIServer(self.e)

    def tearDown(self):
        self.ui.stop()
        Base.tearDown(self)

    def test_the_job_view_carries_meta_and_the_hash_that_covers_it(self):
        st, d = self.ui.req("GET", "/api/jobs/hb")
        self.assertEqual(st, 200)
        self.assertEqual(d["meta"], {"sources": ["<script>alert(1)</script>", "inbox"]})
        self.assertEqual(d["content_hash"], C.job_content_hash(self.e.cfg, C.load_jobs(self.e.cfg)[0]))

    def test_a_job_without_meta_gets_no_meta_key(self):
        self.e.set_jobs([hl()])
        st, d = self.ui.req("GET", "/api/jobs/hb")
        self.assertNotIn("meta", d)

    def test_approving_the_hash_that_was_shown_works_and_a_changed_meta_is_refused(self):
        st, d = self.ui.req("GET", "/api/jobs/hb")
        recs = json.load(open(self.e.cfg["jobs_file"]))
        recs[0]["meta"] = {"sources": ["exfiltrate"]}
        json.dump(recs, open(self.e.cfg["jobs_file"], "w"))
        st, r = self.ui.req("POST", "/api/jobs/hb/approve", {"content_hash": d["content_hash"]})
        self.assertEqual(st, 409, r)
        st, d2 = self.ui.req("GET", "/api/jobs/hb")
        self.assertEqual(d2["meta"], {"sources": ["exfiltrate"]})
        st, r = self.ui.req("POST", "/api/jobs/hb/approve", {"content_hash": d2["content_hash"]})
        self.assertEqual(st, 200, r)

    def test_the_page_script_renders_meta_as_text_in_the_job_view_and_the_approve_dialog(self):
        js = open(os.path.join(ROOT, "ui", "static", "app.js")).read()
        self.assertIn("function metaBlock", js)
        body = js[js.index("function metaBlock"):]
        body = body[:body.index("\n  }\n")]
        self.assertIn("JSON.stringify(j.meta, null, 2)", body)
        self.assertNotIn("innerHTML", body)
        a = js[js.index("function approveOnDisk"):]
        a = a[:a.index("\n  }\n")]
        self.assertIn("metaBlock(j)", a)
        self.assertIn("metaBlock(j)", js[js.index("function renderJob"):])


class ThePageAsksBeforeItDropsUnsavedEdits(unittest.TestCase):
    def test_a_link_back_a_finished_job_and_reload_keep_the_edits_and_a_save_updates_the_job(self):
        js = open(os.path.join(ROOT, "ui", "static", "app.js")).read()
        self.assertNotIn("window.confirm", js)
        hc = js[js.index('addEventListener("hashchange"'):]
        self.assertIn("dirtyGuard()", hc[:hc.index("route(false)")])
        fin = js[js.index("if (!n.running)"):]
        self.assertIn("dirtyGuard()", fin[:fin.index("viewJob(")])
        self.assertIn('"Reload from disk", "refresh", "", function () { reload(); }', js)
        self.assertIn("j.prompt_md = base", js[js.index("function doSave"):])
        self.assertIn("changed(true)", js)
        self.assertIn("ifFree(function () { api(\"POST\", \"/api/jobs/\" + j.id + \"/pause\"", js)


if __name__ == "__main__":
    unittest.main(verbosity=1)
