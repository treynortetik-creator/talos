#!/usr/bin/env python3
"""Scheduler updates preserve live jobs, pauses and a working launch agent."""
import os
from pathlib import Path
import plistlib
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

    def age(self, path, minutes):
        t = time.time() - minutes * 60
        os.utime(path, (t, t))

    def test_an_old_claim_whose_run_is_alive_is_still_busy(self):
        name = "claim-morning-2026-10-05-0123456789"
        self.claim(name, {"pid": os.getpid(), "run_id": "x"})
        self.age(os.path.join(self.state, name), 120)
        self.assertIn(name, cli(self.e, "busy").stdout)

    def test_the_tick_lifts_a_hold_a_refresh_left_behind(self):
        cli(self.e, "hold")
        self.age(self.paused, 20)
        self.assertEqual(self.e.due(NOW)[1], ["morning|2026-10-05"])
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
            **{"CHRONOS_LAUNCHCTL": "true", **self.env},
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

    def test_a_scheduler_that_runs_in_the_other_talos_checkout_moves_to_this_one(self):
        self.tick(self.old)
        agent = self.home / "agent"
        (agent / ".claude").mkdir(parents=True)
        (self.talos / "agent-dir").write_text(str(agent))
        settings = agent / ".claude/settings.json"
        settings.write_text(json.dumps({"hooks": {"SessionStart": [{"hooks": [
            {"type": "command", "command": f"python3 {self.old}/hooks/chronos-session-start.py"}]}]}}))
        self.refresh()
        self.assertNotIn("--copy", self.installs()[0])
        self.assertIn(f"{self.new}/bin/chronos-tick.sh", (self.agents / "io.github.chronos.tick.plist").read_text())
        self.assertIn(f"{self.new}/hooks/", settings.read_text())
        self.assertNotIn(f"{self.old}/", settings.read_text())
        self.assertEqual(self.recorded(), str(self.new))
        self.assertTrue((self.old / "bin/chronos").exists())

    def test_a_chronos_that_is_not_talos_s_is_left_alone(self):
        for folder in (self.checkout("someone", talos=False), self.home / "my-chronos"):
            folder.mkdir(parents=True, exist_ok=True)
            self.record(folder)
            self.assert_untouched(self.refresh())
            self.assertEqual(self.recorded(), str(folder))

    def test_a_control_page_that_runs_in_this_checkout_is_started_again_once(self):
        calls, launchctl = self.home / "calls", self.home / "launchctl"
        launchctl.write_text(f'#!/bin/bash\necho "$*" >> "{calls}"\n[ "$1" != print ] || [ ! -e "{self.home}/unloaded" ]\n')
        launchctl.chmod(0o755)
        self.env["CHRONOS_LAUNCHCTL"] = str(launchctl)
        self.record(self.new)
        self.tick(self.new)
        page = self.agents / "io.github.chronos.ui.plist"

        def restarts():
            calls.write_text("")
            self.assert_untouched(self.refresh())
            return [c for c in calls.read_text().splitlines() if not c.startswith("print ")]

        page.write_text(f"<string>{self.new}/ui/server.py</string>\n")
        self.assertEqual(restarts(), [f"kickstart -k gui/{os.getuid()}/io.github.chronos.ui"])
        (self.home / "unloaded").touch()
        self.assertEqual(restarts(), [])
        (self.home / "unloaded").unlink()
        page.write_text("<string>/somewhere/else/ui/server.py</string>\n")
        self.assertEqual(restarts(), [])

    def test_a_job_running_during_the_update_leaves_a_note_and_the_next_quiet_run_finishes(self):
        for recorded in (self.new, self.old):
            with self.subTest(recorded=recorded):
                self.record(recorded)
                shutil.copy2(self.old / "lib/chronoslib.py", self.live / "lib")
                claim = Path(self.e.cfg["state_dir"]) / "claim-morning-2026-10-05-0123456789"
                claim.mkdir(parents=True)
                before = len(self.installs())
                self.refresh()
                self.assertEqual((self.recorded(), len(self.installs())), (str(recorded), before))
                self.assertEqual(self.pending.read_text().strip(), str(self.new))
                claim.rmdir()
                self.refresh()
                self.assertFalse(self.pending.exists())
                self.assertEqual(self.recorded(), str(self.new))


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


if __name__ == "__main__":
    unittest.main(verbosity=1)
