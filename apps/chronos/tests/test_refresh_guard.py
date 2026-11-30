#!/usr/bin/env python3
"""What Talos's update asks Chronos before it replaces the installed copy (apps/chronos/refresh-live.sh): `chronos busy` lists every live
claim, whatever its shape (a clock slot, a Run now key, a trigger EVENT run), and `chronos hold` / `chronos unhold` pause new starts for
the length of the copy with the same marker the tick already honours (PAUSED), never touching a PAUSED the owner made. Real CLI, throwaway
home, fixed clock."""
import os
import subprocess
import sys
import time
import unittest
import warnings

warnings.simplefilter("ignore", ResourceWarning)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from api_helpers import *  # noqa: E402,F401,F403

NOW = "2026-10-05T09:30"      # a Monday; the job below fires at 09:00 and is past its grace


def cli(e, *args):
    return e.run([sys.executable, CLI] + list(args), CHRONOS_NOW=NOW)


class RefreshGuard(unittest.TestCase):
    def setUp(self):
        self.e = Env([job("morning")])
        self.state = self.e.cfg["state_dir"]
        self.paused = self.e.cfg["pause_all"]

    def tearDown(self):
        self.e.cleanup()

    def claim(self, name, owner=None):
        os.makedirs(os.path.join(self.state, name))
        if owner is not None:
            json.dump(owner, open(os.path.join(self.state, name + ".owner.json"), "w"))

    def test_busy_is_empty_with_no_claims(self):
        r = cli(self.e, "busy")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, ""), r.stderr)

    def test_busy_names_a_clock_claim_a_run_now_claim_and_an_event_claim(self):
        self.claim("claim-morning-2026-10-05")
        self.claim("claim-morning-2026-10-05T0930")
        self.claim("claim-morning-2026-10-05-0123456789")           # a trigger run: claim-<id>-<date>-<10 hex>
        r = cli(self.e, "busy")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(l.split("|")[0] for l in r.stdout.splitlines() if l), ["morning"] * 3, r.stdout)
        self.assertIn("claim-morning-2026-10-05-0123456789", r.stdout)

    def test_busy_ignores_a_claim_whose_run_died(self):
        p = subprocess.Popen([sys.executable, "-c", "pass"])
        p.wait()
        self.claim("claim-morning-2026-10-05-0123456789", {"pid": p.pid, "run_id": "x"})
        r = cli(self.e, "busy")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, ""), r.stderr)

    def test_busy_counts_a_claim_whose_run_is_alive(self):
        self.claim("claim-morning-2026-10-05-0123456789", {"pid": os.getpid(), "run_id": "x"})
        self.assertIn("claim-morning-2026-10-05-0123456789", cli(self.e, "busy").stdout)

    def test_hold_stops_the_tick_starting_anything_and_unhold_lets_it_again(self):
        _r, due = self.e.due(NOW)
        self.assertEqual(due, ["morning|2026-10-05"])
        r = cli(self.e, "hold")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "HELD"), r.stderr)
        self.assertTrue(os.path.exists(self.paused))
        self.assertEqual(self.e.due(NOW)[1], [])
        r = cli(self.e, "unhold")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(self.paused))
        self.assertEqual(self.e.due(NOW)[1], ["morning|2026-10-05"])

    def test_a_pause_the_owner_made_is_never_taken_or_removed(self):
        open(self.paused, "w").close()
        r = cli(self.e, "hold")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "ALREADY"), r.stderr)
        cli(self.e, "unhold")
        self.assertTrue(os.path.exists(self.paused))

    def age(self, path, minutes):
        t = time.time() - minutes * 60
        os.utime(path, (t, t))

    def test_an_old_claim_with_no_owner_file_is_not_busy_and_a_fresh_one_is(self):
        name = "claim-morning-2026-10-05-0123456789"
        self.claim(name)
        self.assertIn(name, cli(self.e, "busy").stdout)
        self.age(os.path.join(self.state, name), 120)           # older than stale_claim_min (45): its run is long gone
        self.assertEqual(cli(self.e, "busy").stdout.strip(), "")

    def test_an_old_claim_whose_run_is_alive_is_still_busy(self):
        name = "claim-morning-2026-10-05-0123456789"
        self.claim(name, {"pid": os.getpid(), "run_id": "x"})
        self.age(os.path.join(self.state, name), 120)
        self.assertIn(name, cli(self.e, "busy").stdout)

    def test_an_event_run_writes_its_pid_so_a_live_one_is_busy_and_a_dead_one_is_not(self):
        name = "claim-morning-2026-10-05-0123456789"
        os.makedirs(os.path.join(self.state, name))
        r = cli(self.e, "runlog", "open", "--id", "morning", "--ds", "2026-10-05", "--trigger-kind", "event", "--hash", "0123456789", "--pid", str(os.getpid()))
        self.assertEqual(r.returncode, 0, r.stderr)
        owner = os.path.join(self.state, name + ".owner.json")
        self.assertEqual(json.load(open(owner))["pid"], os.getpid())
        self.age(os.path.join(self.state, name), 120)
        self.assertIn(name, cli(self.e, "busy").stdout)
        p = subprocess.Popen([sys.executable, "-c", "pass"])
        p.wait()
        d = json.load(open(owner))
        d["pid"] = p.pid
        json.dump(d, open(owner, "w"))
        self.assertEqual(cli(self.e, "busy").stdout.strip(), "")

    def test_the_tick_lifts_a_hold_a_refresh_left_behind(self):
        cli(self.e, "hold")
        self.age(self.paused, 20)
        self.assertEqual(self.e.due(NOW)[1], ["morning|2026-10-05"])
        self.assertFalse(os.path.exists(self.paused))

    def test_a_young_hold_stays_through_a_tick(self):
        cli(self.e, "hold")
        self.age(self.paused, 2)
        self.assertEqual(self.e.due(NOW)[1], [])
        self.assertTrue(os.path.exists(self.paused))

    def test_an_owners_pause_is_never_lifted_by_age(self):
        open(self.paused, "w").close()
        self.age(self.paused, 24 * 60)
        self.assertEqual(self.e.due(NOW)[1], [])
        self.assertTrue(os.path.exists(self.paused))

    def test_unhold_with_a_minimum_age_lifts_only_an_old_hold_and_says_so(self):
        cli(self.e, "hold")
        self.age(self.paused, 2)
        self.assertEqual(cli(self.e, "unhold", "--stale-min", "10").stdout.strip(), "")
        self.assertTrue(os.path.exists(self.paused))
        self.age(self.paused, 20)
        self.assertEqual(cli(self.e, "unhold", "--stale-min", "10").stdout.strip(), "LIFTED")
        self.assertFalse(os.path.exists(self.paused))

    def owner_taps_pause_all_during_a_hold(self, tap):
        self.assertEqual(cli(self.e, "hold").stdout.strip(), "HELD")
        tap()
        self.assertEqual(cli(self.e, "unhold").stdout.strip(), "", "the update's unhold took the owner's pause")
        self.assertTrue(os.path.exists(self.paused))
        self.age(self.paused, 24 * 60)                          # nor may the tick lift it later as a hold that was left behind
        self.assertEqual(self.e.due(NOW)[1], [])
        self.assertTrue(os.path.exists(self.paused))

    def test_pause_all_through_the_api_during_a_hold_outlives_the_update(self):
        def tap():
            out, _r = api(self.e, ["pause"], {"scope": "all", "paused": True}, now=NOW)
            self.assertTrue(out["paused_all"])
        self.owner_taps_pause_all_during_a_hold(tap)

    def test_pause_all_in_the_web_ui_during_a_hold_outlives_the_update(self):
        def tap():
            code = "import sys; sys.path.insert(0, sys.argv[1]); import server; print(server.set_pause_all(True)['paused_all'])"
            r = self.e.run([sys.executable, "-c", code, os.path.dirname(SERVER)])
            self.assertEqual(r.stdout.strip(), "True", r.stderr)
        self.owner_taps_pause_all_during_a_hold(tap)

    def event_claim_of_this_process(self):
        """A claim as a live event run records it, with the real `runlog open`. -> (claim name, owner file path, owner dict)."""
        name = "claim-morning-2026-10-05-0123456789"
        os.makedirs(os.path.join(self.state, name))
        r = cli(self.e, "runlog", "open", "--id", "morning", "--ds", "2026-10-05", "--trigger-kind", "event", "--hash", "0123456789", "--pid", str(os.getpid()))
        self.assertEqual(r.returncode, 0, r.stderr)
        owner = os.path.join(self.state, name + ".owner.json")
        return name, owner, json.load(open(owner))

    def as_an_earlier_process(self, d):
        """The same record, made by a process that had this pid before: every recorded start differs from the one running now."""
        for k in ("pid_start", "pid_id"):
            if k in d:
                d[k] = "Thu Jan  1 00:00:00 1970"

    def test_a_claim_whose_pid_now_belongs_to_another_process_is_not_busy(self):
        _name, owner, d = self.event_claim_of_this_process()
        self.as_an_earlier_process(d)
        json.dump(d, open(owner, "w"))
        r = cli(self.e, "busy")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, ""), r.stderr)

    def test_a_recycled_pid_that_may_not_be_signalled_is_not_busy(self):
        _name, owner, d = self.event_claim_of_this_process()
        self.as_an_earlier_process(d)
        d["pid"] = 1                                    # a system process: signalling it is refused (EPERM) for anyone but root
        json.dump(d, open(owner, "w"))
        self.assertEqual(cli(self.e, "busy").stdout.strip(), "")

    def test_a_live_run_stays_busy_when_the_reader_has_another_time_zone_and_language(self):
        name, _owner, _d = self.event_claim_of_this_process()
        for tz, lang in (("Pacific/Auckland", "fr_FR.UTF-8"), ("UTC", "C"), ("America/New_York", "de_DE.UTF-8")):
            r = self.e.run([sys.executable, CLI, "busy"], CHRONOS_NOW=NOW, TZ=tz, LANG=lang, LC_ALL=lang)
            self.assertIn(name, r.stdout, "%s %s: %s" % (tz, lang, r.stderr))

    def test_a_record_without_the_process_identity_is_judged_by_the_pid_alone(self):
        name, owner, d = self.event_claim_of_this_process()
        d.pop("pid_id", None)                           # written by an earlier Chronos: its start time depends on the writer's time zone
        d["pid_start"] = "Thu Jan  1 00:00:00 1970"
        json.dump(d, open(owner, "w"))
        self.assertIn(name, cli(self.e, "busy").stdout)

    def test_unhold_with_nothing_held_is_fine(self):
        r = cli(self.e, "unhold")
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=1)
