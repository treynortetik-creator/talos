#!/usr/bin/env python3
"""What Talos's update asks Chronos before it replaces the installed copy (apps/chronos/refresh-live.sh): `chronos busy` lists every live
claim, whatever its shape (a clock slot, a Run now key, a trigger EVENT run), and `chronos hold` / `chronos unhold` pause new starts for
the length of the copy with the same marker the tick already honours (PAUSED), never touching a PAUSED the owner made. Real CLI, throwaway
home, fixed clock."""
import os
from pathlib import Path
import plistlib
import re
import select
import shutil
import signal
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


def tick_entry(home, config, *program, every=300):
    """The tick's launchd entry as an installer writes it: an update leaves any other as it is."""
    logs = f"{home}/.chronos/logs/launchd"
    return plistlib.dumps({
        "Label": "io.github.chronos.tick", "ProgramArguments": [*map(str, program)],
        "EnvironmentVariables": {"CHRONOS_CONFIG": config, "TALOS_PYTHON": ""},
        "StartInterval": every, "RunAtLoad": True, "AbandonProcessGroup": True, "ProcessType": "Background",
        "StandardOutPath": f"{logs}.out", "StandardErrorPath": f"{logs}.err"})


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

    def hold_on_a_full_disk(self):
        """`chronos hold` where a file can be made but nothing written into it: a file size limit of 0 stands in for a full disk."""
        return self.e.run(["/bin/bash", "-c", 'ulimit -f 0; exec "$@"', "x", sys.executable, CLI, "hold"], CHRONOS_NOW=NOW)

    def markers(self):
        return sorted(n for n in os.listdir(os.path.dirname(self.paused)) if n.startswith("PAUSED") and n != "PAUSED.lock")

    def test_a_hold_on_a_full_disk_never_leaves_the_scheduler_paused(self):
        self.assertEqual(self.e.due(NOW)[1], ["morning|2026-10-05"])
        r = self.hold_on_a_full_disk()
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(r.stdout.strip(), "")                  # so refresh-live.sh never calls unhold
        self.assertEqual(self.markers(), [], "a marker without the hold's note reads as the owner's own Pause all")
        self.assertEqual(self.e.due(NOW)[1], ["morning|2026-10-05"])
        self.assertEqual(cli(self.e, "hold").stdout.strip(), "HELD")    # room again: the next update holds and lifts as ever
        self.assertEqual(cli(self.e, "unhold").stdout.strip(), "LIFTED")
        self.assertEqual(self.markers(), [])

    def test_a_hold_on_a_full_disk_leaves_the_owners_pause_alone(self):
        open(self.paused, "w").close()
        r = self.hold_on_a_full_disk()
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "ALREADY"), r.stderr)
        cli(self.e, "unhold")
        self.assertEqual(self.markers(), ["PAUSED"])
        self.assertEqual(os.path.getsize(self.paused), 0)

    def hold_with(self, patch):
        """`hold_all` in a process of its own, after `patch` (code that sees C and P, the marker's path) has run."""
        code = "import os, signal, sys; sys.path.insert(0, sys.argv[1]); import chronoslib as C; cfg = C.load_config(); P = cfg['pause_all']\n%s\nprint(C.hold_all(cfg))" % patch
        return self.e.run([sys.executable, "-c", code, os.path.join(os.path.dirname(os.path.dirname(CLI)), "lib")], CHRONOS_NOW=NOW)

    def test_a_hold_killed_before_its_note_is_written_never_leaves_the_scheduler_paused(self):
        # the update's deadline kills a slow hold: die where the note would be written
        r = self.hold_with("C.os.fdopen = lambda *a, **k: os.kill(os.getpid(), signal.SIGKILL)")
        self.assertEqual(r.returncode, -signal.SIGKILL, r.stderr)
        self.assertFalse(os.path.exists(self.paused))
        self.assertEqual(self.e.due(NOW)[1], ["morning|2026-10-05"])
        self.assertEqual(cli(self.e, "hold").stdout.strip(), "HELD")    # and what it left does not stop the next one
        self.assertEqual(self.markers(), ["PAUSED"])

    def test_a_pause_made_by_hand_while_the_note_is_written_is_kept(self):
        # `touch PAUSED` takes no lock: it lands just before the marker is put in place
        r = self.hold_with("link = os.link\ndef late(a, b):\n    open(P, 'w').close()\n    link(a, b)\nC.os.link = late")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "ALREADY"), r.stderr)
        cli(self.e, "unhold")
        self.assertEqual(self.markers(), ["PAUSED"])
        self.assertEqual(os.path.getsize(self.paused), 0)

    def test_of_holds_made_at_the_same_time_only_one_is_held(self):
        for _ in range(5):
            env = self.e.env(CHRONOS_NOW=NOW)
            ps = [subprocess.Popen([sys.executable, CLI, "hold"], env=env, stdout=subprocess.PIPE, text=True) for _ in range(6)]
            self.assertEqual(sorted(p.communicate(timeout=60)[0].strip() for p in ps), ["ALREADY"] * 5 + ["HELD"])
            self.assertEqual(self.markers(), ["PAUSED"])
            self.assertEqual(cli(self.e, "unhold").stdout.strip(), "LIFTED")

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


class RefreshFollowsTheCheckoutInUse(unittest.TestCase):
    """The kit's record names a folder that is not the checkout being refreshed: another Talos checkout is Talos's own and is followed;
    anything else is left alone. The installer is a stand-in that does what the real one does to the files and the tick."""

    INSTALLER = """echo "$*" >> "$HOME/installs"
s="$(cd "$(dirname "$0")" && pwd -P)"; run="$s"
case " $* " in *" --copy "*) run="$HOME/.local/share/chronos"
  for d in bin lib ui hooks examples; do rm -r "$run/$d"; cp -R "$s/$d" "$run/$d"; done ;; esac
echo "<string>$run/bin/chronos-tick.sh</string>" > "$CHRONOS_LAUNCHAGENTS_DIR/io.github.chronos.tick.plist"
"""

    def setUp(self):
        self.e = Env([job("morning")])
        self.addCleanup(self.e.cleanup)
        self.home = Path(os.path.realpath(self.e.tmp)) / "user"
        self.live = self.home / ".local/share/chronos"
        self.old = self.checkout("old-talos")
        self.new = self.checkout("talos")
        (self.new / "lib/chronoslib.py").open("a").write("# newer\n")
        shutil.copytree(self.old, self.live)
        self.talos = self.home / ".config/talos"
        self.talos.mkdir(parents=True)
        self.agents = self.home / "Library/LaunchAgents"
        self.agents.mkdir(parents=True)
        self.tick(self.live)
        self.record(self.old)
        self.pending = self.talos / "chronos-refresh-pending"
        self.env = {}

    def checkout(self, name, talos=True):
        root = self.home / name
        d = root / "apps/chronos"
        for n in ("bin", "lib", "ui", "hooks", "examples"):
            shutil.copytree(Path(ROOT) / n, d / n, ignore=shutil.ignore_patterns("__pycache__"))
        for n in ("refresh-live.sh", "old-clone.sh", "named-launcher.sh"):
            shutil.copy2(Path(ROOT) / n, d)
        (d / "install.sh").write_text(self.INSTALLER)
        if talos:
            (root / "kit/scripts").mkdir(parents=True)
            (root / "kit/install.sh").touch()
            for n in ("talos-jobs.py", "_talos_py.sh"):
                shutil.copy2(Path(ROOT) / "../../kit/scripts" / n, root / "kit/scripts")
        return d

    def tick(self, folder):
        (self.agents / "io.github.chronos.tick.plist").write_text(f"<string>{folder}/bin/chronos-tick.sh</string>\n")

    def record(self, folder):
        (self.talos / "chronos-dir").write_text(f"{folder}\n")

    def recorded(self):
        return (self.talos / "chronos-dir").read_text().strip()

    def installs(self):
        f = self.home / "installs"
        return f.read_text().splitlines() if f.exists() else []

    def refresh(self):
        env = self.e.env(
            HOME=str(self.home), XDG_CONFIG_HOME=str(self.home / ".config"), CHRONOS_LAUNCHAGENTS_DIR=str(self.agents),
            CHRONOS_LAUNCHCTL="true", **self.env,
        )
        r = subprocess.run(["/bin/bash", str(self.new / "refresh-live.sh")], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(Path(self.e.cfg["pause_all"]).exists())
        return r.stdout.strip()

    def is_new(self, folder):
        return (folder / "lib/chronoslib.py").read_bytes() == (self.new / "lib/chronoslib.py").read_bytes()

    def assert_untouched(self, out=""):
        self.assertEqual((out, self.installs()), ("", []))
        self.assertFalse(self.is_new(self.live))
        self.assertFalse(self.pending.exists())

    def test_another_talos_checkout_recorded_the_copy_is_refreshed_and_the_record_moves(self):
        self.assertEqual(self.refresh(), "The scheduler was updated too.")
        self.assertTrue(self.is_new(self.live))
        self.assertEqual(self.recorded(), str(self.new))
        self.assertEqual(self.refresh(), "")
        self.assertEqual(len(self.installs()), 1)

    def test_the_copy_is_current_already_only_the_record_moves(self):
        shutil.copy2(self.new / "lib/chronoslib.py", self.live / "lib")
        self.assertEqual((self.refresh(), self.installs(), self.recorded()), ("", [], str(self.new)))

    def test_a_scheduler_in_place_is_installed_again_only_for_what_launchd_starts(self):
        self.record(self.new)
        named, plist = self.agents / "Talos", self.agents / "io.github.chronos.tick.plist"

        def starts(*first, every=300):
            config = self.e.env().get("CHRONOS_CONFIG") or f"{self.home}/.config/chronos/config.json"
            plist.write_bytes(tick_entry(self.home, config, *first, f"{self.new}/bin/chronos-tick.sh", every=every))

        starts("/bin/bash")                             # from before the name: once
        self.assertEqual(self.refresh(), "The scheduler was updated too.")
        self.assertEqual(self.installs()[0].split()[0], "--no-copy")
        self.assertEqual(subprocess.run([str(named), "-c", "echo $0-$1", "a", "b"], capture_output=True, text=True).stdout, "a-b\n")
        written = named.read_bytes()
        starts(named)
        self.assertEqual((self.refresh(), len(self.installs())), ("", 1))
        named.unlink()                                  # launchd has nothing to start any more
        self.assertEqual((self.refresh(), len(self.installs())), ("The scheduler was updated too.", 2))
        named.touch(mode=0o755)
        named.chmod(0o644)
        starts(named)
        self.assertEqual((self.refresh(), len(self.installs())), ("The scheduler was updated too.", 3))
        for first in (("/usr/bin/caffeinate", "-i", "/bin/bash"), (named,)):   # somebody's own change
            starts(*first, every=60)
            before = plist.read_bytes()
            named.write_bytes(b"")                      # empty, and still to be run
            named.chmod(0o755)
            self.assertEqual((self.refresh(), len(self.installs()), plist.read_bytes()), ("", 3, before))
        self.assertEqual(named.read_bytes(), written)   # the entry that starts through it gets it back

    def test_a_scheduler_that_runs_in_the_other_talos_checkout_moves_to_this_one(self):
        self.tick(self.old)
        agent = self.home / "agent"
        (agent / ".claude").mkdir(parents=True)
        (self.talos / "agent-dir").write_text(str(agent))
        settings = agent / ".claude/settings.json"
        settings.write_text(json.dumps({"hooks": {"SessionStart": [{"hooks": [
            {"type": "command", "command": f"python3 {self.old}/hooks/chronos-session-start.py"}]}]}}))
        self.assertEqual(self.refresh(), "The scheduler was updated too.")
        self.assertNotIn("--copy", self.installs()[0])
        self.assertIn(f"{self.new}/bin/chronos-tick.sh", (self.agents / "io.github.chronos.tick.plist").read_text())
        self.assertIn(f"{self.new}/hooks/", settings.read_text())
        self.assertNotIn(f"{self.old}/", settings.read_text())
        self.assertEqual(self.recorded(), str(self.new))
        self.assertTrue((self.old / "bin/chronos").exists())

    def test_a_move_that_stopped_before_the_record_is_finished(self):
        self.tick(self.new)
        self.assertEqual((self.refresh(), self.installs(), self.recorded()), ("", [], str(self.new)))

    def test_an_agent_with_no_chronos_hook_gets_none(self):
        agent = self.home / "agent"
        (agent / ".claude").mkdir(parents=True)
        (self.talos / "agent-dir").write_text(str(agent))
        (agent / ".claude/settings.json").write_text("{}")
        self.refresh()
        self.assertEqual((agent / ".claude/settings.json").read_text(), "{}")

    def test_a_chronos_that_is_not_talos_s_is_left_alone(self):
        for folder in (self.checkout("someone", talos=False), self.home / "my-chronos"):
            folder.mkdir(parents=True, exist_ok=True)
            self.record(folder)
            self.assert_untouched(self.refresh())
            self.assertEqual(self.recorded(), str(folder))

    def test_a_recorded_folder_that_is_gone_is_left_alone_and_the_log_says_so(self):
        shutil.rmtree(self.old.parent.parent)
        self.assert_untouched(self.refresh())
        self.assertEqual(self.recorded(), str(self.old))
        self.assertIn(f"{self.old}, which is not there", (self.talos / "chronos-refresh.log").read_text())

    def test_the_app_s_own_checkout_decides_which_one_is_in_use(self):
        app = self.home / "Library/Application Support/app.talos.desktop"
        app.mkdir(parents=True)
        (app / "checkout").write_text(f"{self.old.parent.parent}\n")
        self.assert_untouched(self.refresh())
        self.assertEqual(self.recorded(), str(self.old))
        (app / "checkout").write_text(f"{self.new.parent.parent}\n")
        self.assertEqual(self.refresh(), "The scheduler was updated too.")
        self.assertEqual(self.recorded(), str(self.new))

    def test_a_job_running_during_the_update_leaves_a_note_and_the_next_quiet_run_finishes(self):
        for recorded in (self.new, self.old):
            with self.subTest(recorded=recorded):
                self.record(recorded)
                shutil.copy2(self.old / "lib/chronoslib.py", self.live / "lib")
                claim = Path(self.e.cfg["state_dir"]) / "claim-morning-2026-10-05-0123456789"
                claim.mkdir(parents=True)
                before = len(self.installs())
                self.assertEqual(self.refresh(), "The scheduler wasn't updated this time (a job was running). It'll try again soon.")
                self.assertEqual((self.recorded(), len(self.installs())), (str(recorded), before))
                self.assertEqual(self.pending.read_text().strip(), str(self.new))
                claim.rmdir()
                self.assertEqual(self.refresh(), "The scheduler was updated too.")
                self.assertFalse(self.pending.exists())
                self.assertEqual(self.recorded(), str(self.new))

    def test_the_clone_an_older_kit_made_moves_at_the_next_quiet_run_after_a_job(self):
        old = self.home / ".local/share/talos/chronos"
        shutil.copytree(self.old, old)
        git = lambda *a: subprocess.run(["git", "-C", str(old), "-c", "user.name=t", "-c", "user.email=t@example.com", *a],
                                        check=True, capture_output=True, text=True).stdout.strip()
        git("init", "-q")
        git("remote", "add", "origin", "https://github.com/treynortetik-creator/chronos")
        git("add", "-A")
        git("commit", "-q", "-m", "x")
        self.env = {"TALOS_OLD_CLONE_PINS": git("rev-parse", "HEAD"), "CHRONOS_OLD_CLONE_SETTLE_S": "0"}
        self.record(old)
        self.tick(old)
        claim = Path(self.e.cfg["state_dir"]) / "claim-morning-2026-10-05"
        claim.mkdir(parents=True)
        self.assertEqual(self.refresh(), "The scheduler wasn't updated this time (a job was running). It'll try again soon.")
        self.assertEqual((self.recorded(), self.installs()), (str(old), []))
        self.assertTrue(self.pending.exists())
        claim.rmdir()
        self.assertIn("Your scheduler now runs from the copy that comes with Talos.", self.refresh())
        self.assertEqual((self.recorded(), self.pending.exists()), (str(self.new), False))
        self.assertIn(f"{self.new}/bin/chronos-tick.sh", (self.agents / "io.github.chronos.tick.plist").read_text())

    def test_an_installer_that_fails_is_not_tried_again_by_itself(self):
        self.pending.write_text(f"{self.new}\n")
        (self.new / "install.sh").write_text("exit 14\n")
        self.assertIn("didn't finish updating", self.refresh())
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.recorded(), str(self.old))


class RefreshInstaller(unittest.TestCase):
    def setUp(self):
        self.e = Env([])
        self.addCleanup(self.e.cleanup)
        self.home = Path(self.e.tmp) / "user"
        self.src = Path(self.e.tmp) / "checkout"
        self.live = self.home / ".local/share/chronos"
        for name in ("bin", "lib", "ui", "hooks", "examples"):
            shutil.copytree(Path(ROOT) / name, self.src / name, ignore=shutil.ignore_patterns("__pycache__"))
            shutil.copytree(self.src / name, self.live / name)
        shutil.copy2(Path(ROOT) / "refresh-live.sh", self.src)
        (self.src / "bin/new-file").touch()
        self.config = self.home / ".config"
        talos = self.config / "talos"
        talos.mkdir(parents=True)
        (talos / "chronos-dir").write_text(str(self.src))
        self.log = talos / "chronos-refresh.log"
        agents = self.home / "Library/LaunchAgents"
        agents.mkdir(parents=True)
        (agents / "io.github.chronos.tick.plist").write_text(f"<string>{self.live}/bin/chronos-tick.sh</string>\n")

    def refresh(self, installer):
        (self.src / "install.sh").write_text(
            'test -f "$CH_HOME/PAUSED" && test -d "$CH_HOME/refresh.lock" || exit 99\n'
            'echo "$$" > "$HOME/installer.pid"\n'
            + installer
        )
        env = self.e.env(
            HOME=str(self.home), XDG_CONFIG_HOME=str(self.config), CH_HOME=self.e.cfg["home_dir"],
            CHRONOS_LAUNCHAGENTS_DIR=str(self.home / "Library/LaunchAgents"),
            CHRONOS_LAUNCHCTL="true", CHRONOS_REFRESH_INSTALL_DEADLINE_S="1",
        )
        p = subprocess.Popen(
            ["/bin/bash", str(self.src / "refresh-live.sh")], env=env, start_new_session=True,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            out, err = p.communicate(timeout=10)
            self.assertEqual(p.returncode, 0, err)
            self.assertFalse(Path(self.e.cfg["pause_all"]).exists())
            self.assertFalse((Path(self.e.cfg["home_dir"]) / "refresh.lock").exists())
            self.assertTrue((self.home / "installer.pid").is_file())
            return out.strip(), err
        except subprocess.TimeoutExpired:
            self.fail("refresh did not return after the installer deadline")
        finally:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
            for pid_file in self.home.glob("*.pid"):
                try:
                    os.kill(int(pid_file.read_text()), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            p.communicate(timeout=10)

    def assert_installer_timed_out(self, installer):
        out, err = self.refresh('echo "installer progress"\necho "installer warning" >&2\necho "installer waiting"\n' + installer)
        self.assertEqual(
            out,
            f"The scheduler didn't finish updating (its installer was stopped after 1 second). "
            f"Your Talos update is fine. Details: {self.log}.",
        )
        self.assertIn("files may be only partly refreshed", err)
        self.assertIn("By hand: bash ", err)
        self.assertIn("install.sh --copy --no-ui", err)
        log = self.log.read_text()
        self.assertIn("exit 137", log)
        self.assertIn("installer said: installer progress", log)
        self.assertIn("installer said: installer warning", log)
        self.assertIn("installer said: installer waiting", log)

    def test_a_stuck_installer_is_stopped_and_releases_the_refresh(self):
        self.assert_installer_timed_out("exec sleep 60\n")

    def test_an_orphaned_grandchild_holding_stdout_cannot_hang_the_refresh(self):
        self.assert_installer_timed_out(
            "( /bin/bash -c 'trap \"\" TERM; echo \"$$\" > \"$HOME/grandchild.pid\"; exec sleep 60' & )\n"
            "exec sleep 60\n"
        )
        self.assertTrue((self.home / "grandchild.pid").is_file())

    def test_a_normal_installer_keeps_its_arguments_and_success_line(self):
        out, err = self.refresh(
            'printf "%s\\n" "$@" > "$HOME/install-args"\n'
            'cp "$(dirname "$0")/bin/new-file" "$HOME/.local/share/chronos/bin/"\n'
        )
        self.assertEqual(out, "The scheduler was updated too.")
        self.assertEqual(err, "")
        self.assertEqual(
            (self.home / "install-args").read_text().splitlines(),
            ["--copy", "--quiet", "--no-ui", "--workspace", self.e.cfg["workspace"], "--port", "0"],
        )
        self.assertTrue((self.live / "bin/new-file").is_file())

    def test_the_installer_deadline_leaves_room_for_refresh_checks_and_cleanup(self):
        script = (self.src / "refresh-live.sh").read_text()
        installer_limit = int(re.search(r"\bINSTALL_DL=(\d+)", script)[1])
        # Stale unhold, hold, busy and final unhold each get 20 seconds. Add the tick wait and TERM grace.
        self.assertLess(installer_limit + 4 * 20 + 2 + 2, 300)

    def assert_mac_installer_rolled_back(self, interrupt=None):
        for name in ("install.sh", "launchd-guard.sh", "named-launcher.sh", "runtime-copy.sh"):
            shutil.copy2(Path(ROOT) / name, self.src)
        shutil.copytree(Path(ROOT) / "launchd", self.src / "launchd")
        agents = self.home / "Library/LaunchAgents"
        agents.mkdir(parents=True, exist_ok=True)
        tick = agents / "io.github.chronos.tick.plist"
        loaded = self.home / "tick-loaded"
        loaded.touch()
        installer_pid = self.home / "installer.pid"
        ready = self.home / "stubborn.pid"
        stubs = self.home / "stubs"
        stubs.mkdir()
        for name, body in {
            "uname": "echo Darwin\n",
            "plutil": "exit 0\n",
            "xcode-select": "exit 0\n",   # a Mac with the tools: /usr/bin/python3 is real there
            "launchctl": """case "$1" in
  print) test -f "$HOME/tick-loaded" ;;
  bootout) rm -f "$HOME/tick-loaded" ;;
  bootstrap)
    if [ ! -f "$HOME/installer.pid" ]; then
      exec 3>"$HOME/bootstrap-processes"
      echo "$PPID" > "$HOME/installer.pid"
      /bin/bash -c 'trap "" TERM; echo "$$" > "$HOME/stubborn.pid"; exec sleep 60' &
      exec sleep 60
    fi
    touch "$HOME/tick-loaded"
    ;;
  *) exit 99 ;;
esac
""",
        }.items():
            stub = stubs / name
            stub.write_text("#!/bin/bash\n" + body)
            stub.chmod(0o755)
        env = self.e.env(
            HOME=str(self.home), XDG_CONFIG_HOME=str(self.config), PATH=f"{stubs}:/usr/bin:/bin",
            CHRONOS_PYTHON=sys.executable,
            CHRONOS_LAUNCHCTL=str(stubs / "launchctl"), CHRONOS_LAUNCHAGENTS_DIR=str(agents),
            CHRONOS_REFRESH_INSTALL_DEADLINE_S="60" if interrupt else "3",
        )
        old_plist = tick_entry(self.home, env.get("CHRONOS_CONFIG") or f"{self.config}/chronos/config.json",
                               "/bin/bash", f"{self.live}/bin/chronos-tick.sh")
        tick.write_bytes(old_plist)
        # Both hung bootstrap processes keep this FIFO open. EOF confirms they've stopped even if
        # the OS has yet to reap them.
        fifo = self.home / "bootstrap-processes"
        os.mkfifo(fifo)
        read_fd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
        self.addCleanup(os.close, read_fd)
        p = subprocess.Popen(
            ["/bin/bash", str(self.src / "refresh-live.sh")], env=env, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        group = None
        try:
            start_limit = time.monotonic() + 60  # only the setup before the hang: a busy Mac takes over 10 s
            while not (ready.exists() and ready.stat().st_size):
                self.assertIsNone(p.poll(), "refresh exited before bootstrap hung")
                self.assertLess(time.monotonic(), start_limit, "bootstrap did not hang")
                time.sleep(0.02)
            group = int(installer_pid.read_text())
            self.assertEqual(os.getpgid(int(ready.read_text())), group)
            self.assertFalse(select.select([read_fd], [], [], 0)[0])
            self.assertFalse(loaded.exists(), "bootstrap must hang after bootout")
            self.assertTrue(Path(self.e.cfg["pause_all"]).exists())
            self.assertTrue((Path(self.e.cfg["home_dir"]) / "refresh.lock").is_dir())
            if interrupt:
                os.killpg(p.pid, interrupt)
            with self.subTest("refresh exited"):
                try:
                    p.wait(timeout=5 if interrupt else 12)
                except subprocess.TimeoutExpired:
                    self.fail("refresh stayed stuck with the installer")
                self.assertEqual(p.returncode, 128 + interrupt if interrupt else 0)
            with self.subTest("tick loaded again"):
                self.assertTrue(loaded.exists(), "the installer did not reload the tick")
                self.assertEqual(tick.read_bytes(), old_plist)
            with self.subTest("hold lifted"):
                self.assertFalse(Path(self.e.cfg["pause_all"]).exists())
            with self.subTest("lock removed"):
                self.assertFalse((Path(self.e.cfg["home_dir"]) / "refresh.lock").exists())
            with self.subTest("installer and descendants stopped"):
                self.assertTrue(select.select([read_fd], [], [], 0)[0], "a bootstrap process still holds the FIFO")
                self.assertEqual(os.read(read_fd, 1), b"")
                with self.assertRaises(ProcessLookupError):
                    os.kill(group, 0)
        finally:
            if group is None and installer_pid.exists():
                group = int(installer_pid.read_text())
            for pgid in (group, p.pid):
                if pgid is not None:
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            p.wait(timeout=5)

    def test_mac_deadline_restores_the_tick_and_releases_the_refresh(self):
        self.assert_mac_installer_rolled_back()

    def test_mac_group_term_restores_the_tick_and_releases_the_refresh(self):
        self.assert_mac_installer_rolled_back(signal.SIGTERM)

    def test_mac_group_hup_restores_the_tick_and_releases_the_refresh(self):
        self.assert_mac_installer_rolled_back(signal.SIGHUP)

    def test_mac_group_int_restores_the_tick_and_releases_the_refresh(self):
        self.assert_mac_installer_rolled_back(signal.SIGINT)


if __name__ == "__main__":
    unittest.main(verbosity=1)
