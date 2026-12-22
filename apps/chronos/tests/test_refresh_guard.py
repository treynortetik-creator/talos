#!/usr/bin/env python3
"""What Talos's update asks Chronos before it replaces the installed copy (apps/chronos/refresh-live.sh): `chronos busy` lists every live
claim, whatever its shape (a clock slot, a Run now key, a trigger EVENT run), and `chronos hold` / `chronos unhold` pause new starts for
the length of the copy with the same marker the tick already honours (PAUSED), never touching a PAUSED the owner made. Real CLI, throwaway
home, fixed clock."""
import os
from pathlib import Path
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
        for name in ("install.sh", "launchd-guard.sh"):
            shutil.copy2(Path(ROOT) / name, self.src)
        shutil.copytree(Path(ROOT) / "launchd", self.src / "launchd")
        agents = self.home / "Library/LaunchAgents"
        agents.mkdir(parents=True, exist_ok=True)
        tick = agents / "io.github.chronos.tick.plist"
        old_plist = f"old plist with {self.live}/bin/chronos-tick.sh\n"
        tick.write_text(old_plist)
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
                self.assertEqual(tick.read_text(), old_plist)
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
