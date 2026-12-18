"""chronos_doctor: `chronos doctor`, a read-only check of the scheduler in plain words. Python 3.9+, standard library only.

It answers five questions: is the tick loaded (launchd on a Mac, the systemd user timer on Linux), when did it last run, is Chronos
paused, which run is stuck (job, pid, age), and the one next step. Exit 0 when all is well, 1 when something needs doing.
It changes nothing. $CHRONOS_LAUNCHCTL, $CHRONOS_SYSTEMCTL and $CHRONOS_TEST_PLATFORM stand in for the real tools in tests only
(CHRONOS_TEST_MODE=1, like every other test seam).
"""
import os
import re
import subprocess
import sys

import chronoslib as C
import chronos_runlog as RL

TICK_LABEL = "io.github.chronos.tick"
TIMER_UNIT = "chronos-tick.timer"
TICK_INTERVAL_S = 300
NO_SESSION = "no_session"                      # tick_loaded's answer when Linux has no systemd user session
BUS_DOWN = re.compile(r"failed to connect to .*bus|no such file or directory|connection refused|no medium found", re.I)
TICK_STALE_S = 2 * TICK_INTERVAL_S + 60       # the adapter's tick_missing rule


def platform():
    p = C.test_seam("CHRONOS_TEST_PLATFORM") or sys.platform
    return "mac" if p in ("darwin", "mac") else "linux"


def tick_loaded(kind):
    """(True | False | None, detail). None = could not be asked here."""
    try:
        if kind == "mac":
            launchctl = C.test_seam("CHRONOS_LAUNCHCTL") or "launchctl"
            if launchctl == "launchctl" and C.pretend_home():
                return None, "this HOME is not your own home folder, so launchd was not asked"
            r = subprocess.run([launchctl, "print", "gui/%d/%s" % (os.getuid(), TICK_LABEL)], capture_output=True, text=True, timeout=15)
            return r.returncode == 0, ""
        systemctl = C.test_seam("CHRONOS_SYSTEMCTL") or "systemctl"
        r = subprocess.run([systemctl, "--user", "is-active", TIMER_UNIT], capture_output=True, text=True, timeout=15)
        state = (r.stdout or "").strip()
        # With no user bus (WSL without systemd, a container) systemctl prints nothing on stdout and "Failed to connect to ... bus"
        # on stderr, exit 1. A manager that answers always prints a state word ("inactive" with exit 3 or 4 for a unit it does not have).
        if r.returncode != 0 and (not state or BUS_DOWN.search(r.stderr or "")):
            return NO_SESSION, (r.stderr or "").strip()[:100]
        return r.returncode == 0 and state == "active", state
    except (OSError, subprocess.SubprocessError) as e:
        return None, str(e)[:100]


def _span(s):
    if s < 90:
        return "%d seconds" % s
    if s < 5400:
        return "%d minutes" % round(s / 60)
    return "%.1f hours" % (s / 3600)


def stuck_runs(cfg, at):
    """[(job, pid or None, age_s)] for every claim older than the run limit (timeout_min + 5)."""
    out = []
    limit = (cfg["timeout_min"] + 5) * 60
    for jid, ds, own in RL.owners(cfg):
        if not own.get("claimed_at") or not os.path.isdir(C.claim_path(cfg, jid, ds)):
            continue
        try:
            age = C.elapsed_s(at, own["claimed_at"])
        except (ValueError, TypeError):
            continue
        if age > limit:
            pid = own.get("pid")
            out.append((jid, pid if isinstance(pid, int) and not isinstance(pid, bool) else None, int(age)))
    return out


def diagnose(cfg, at=None):
    """-> (lines, ok). The last line is the next step when not ok."""
    at = at or C.now()
    kind = platform()
    lines, steps = [], []
    loaded, detail = tick_loaded(kind)
    what = "launchd" if kind == "mac" else "the systemd timer"
    if loaded is True:
        lines.append("Tick: loaded (%s)." % what)
    elif loaded == NO_SESSION:
        lines.append("Tick: there is no systemd user session here, so the timer cannot run.")
        steps.append("Turn systemd on, then run ./install.sh in your Talos folder again. On WSL: put systemd=true under [boot] in /etc/wsl.conf, "
                     "then run wsl --shutdown in Windows. On a server or in a container: loginctl enable-linger for your user.")
    elif loaded is False:
        lines.append("Tick: NOT loaded. %s does not list it, so nothing starts on its own." % ("Launchd" if kind == "mac" else "The systemd timer"))
        steps.append("Run ./install.sh in your Talos folder again; it loads the tick." if kind == "mac"
                     else "Run: systemctl --user enable --now %s (or ./install.sh in your Talos folder)." % TIMER_UNIT)
    else:
        lines.append("Tick: could not be asked (%s)." % (detail or "unknown"))
    age = C.beat_age_s(cfg["beat_file"], at)
    if age is None:
        lines.append("Last tick: never (no heartbeat file yet).")
        if loaded is not False and loaded != NO_SESSION:
            steps.append("Wait five minutes and run this check again; if it still says never, run ./install.sh in your Talos folder again.")
    elif age > TICK_STALE_S:
        lines.append("Last tick: %s ago. That is too long; it runs every 5 minutes." % _span(age))
        if loaded is not False and loaded != NO_SESSION:
            steps.append("Restart it: launchctl kickstart -k gui/$(id -u)/%s" % TICK_LABEL if kind == "mac"
                         else "Start it now: systemctl --user start --no-block chronos-tick.service")
    else:
        lines.append("Last tick: %s ago." % _span(age))
    if os.path.exists(cfg["pause_all"]):
        lines.append("Paused: yes. Nothing starts on its own.")
        steps.append("Tap Resume in the Schedules screen.")
    else:
        lines.append("Paused: no.")
    stuck = stuck_runs(cfg, at)
    for jid, pid, a in stuck:
        lines.append("Stuck run: %s, pid %s, running for %s." % (jid, pid if pid else "unknown", _span(a)))
    if stuck:
        steps.append("Stop the stuck run (kill its pid), or read its log in Schedules > Recent runs.")
    if not steps:
        lines.append("All good. Nothing to do.")
        return lines, True
    lines.append("Next step: %s" % steps[0])
    return lines, False


def run(cfg):
    lines, ok = diagnose(cfg)
    sys.stdout.write("\n".join(lines) + "\n")
    return 0 if ok else 1
