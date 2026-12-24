"""_update_folders.py: `talos-update.py folders`: every agent folder of this Mac that runs the shared kit follows the release `current` names.
The Mac app's own update moves `current` (plugin-release.py ensure --activate) and then runs this, because hooks/ and scripts/ follow the
link but the Talos files inside a folder, its hook list, its migrations and its .talos-version do not. The copying of those Talos files
(sync_agent_files) is in _update_files.py, which `update` and `rollback` use as well. Python 3.9, standard library only."""
import json
import os
import re

from _update_common import FAILED, HALF, OK, Stop, Stops, account_home, app_home, warn


def last_good_folders():
    """Real paths of the agent folders the Talos app has saved a setup for (its last-good store records each agent_dir)."""
    d = os.path.join(app_home(), "last-good")
    out = []
    try:
        names = sorted(os.listdir(d))
    except OSError:
        return out
    for n in names:
        try:
            with open(os.path.join(d, n, "meta.json"), encoding="utf-8") as fh:
                meta = json.load(fh)
        except (OSError, ValueError):
            continue
        raw = meta.get("agent_dir") if isinstance(meta, dict) else None
        if isinstance(raw, str) and os.path.isabs(raw) and os.path.realpath(raw) not in out:
            out.append(os.path.realpath(raw))
    return out


def last_good_version(agent, rel):
    """(name, path) of the newest saved copy that would change the file, never one a restore set aside. A file that equals a saved copy
    goes back to one from BEFORE it: the app saves a damaged file that still parses too, and that damage must not come back (#2461)."""
    d = os.path.join(app_home(), "last-good")
    try:
        names = sorted((n for n in os.listdir(d) if re.fullmatch(r"\d{8}T\d{9}Z", n)), reverse=True)
    except OSError:
        raise Stop("the Talos app's last-good store (%s) does not exist on this Mac, so there is nothing to restore %s from." % (d, rel))
    dst = os.path.join(agent, rel)
    now, found, same = (open(dst, "rb").read() if os.path.isfile(dst) else None), None, False
    for n in names:
        try:
            meta = json.load(open(os.path.join(d, n, "meta.json"), encoding="utf-8"))
        except (OSError, ValueError):
            continue
        other = os.path.realpath(str(meta.get("agent_dir", ""))) != agent or rel not in (meta.get("files") or [])
        if other or meta.get("source") == "restore":
            continue
        p = os.path.join(d, n, *rel.split("/"))
        if not os.path.isfile(p) or os.path.islink(p):
            continue
        if now is not None and open(p, "rb").read() == now:
            found, same = None, True
        elif found is None:
            found = n, p
    if found:
        return found
    if same:
        raise Stop("nothing was restored. %s is the same as a saved copy, and there is no earlier one to go back to. "
                   "To see all saved copies, run: talos restore-last-good --list" % rel)
    raise Stop("the last-good store has no saved copy of %s for this agent folder (%s)." % (rel, agent))


def app_folder():
    """The agent folder the Mac app starts (desktop.json), as a list of one or none: it may have no saved setup yet."""
    home = account_home()
    try:
        with open(os.path.join(home, "Library", "Application Support", "Talos", "desktop.json"), encoding="utf-8") as fh:
            conf = json.load(fh)
    except (OSError, ValueError):
        return []
    raw = conf.get("agent_dir") if isinstance(conf, dict) else None
    if not isinstance(raw, str):
        return []
    if raw == "~" or raw.startswith("~/"):
        raw = home + raw[1:]
    return [os.path.realpath(raw)] if os.path.isabs(raw) else []


def runs_current(agent, vendor):
    """The folder is an agent folder whose hooks/ and scripts/ are links into this kit's `current`. Any other (gone, an older layout, another
    kit folder) did not move with `current`, so there is nothing to bring along, and it is left alone."""
    if not os.path.isfile(os.path.join(agent, ".talos-version")):
        return False
    for d in ("hooks", "scripts"):
        p = os.path.join(agent, d)
        if not os.path.islink(p) or os.path.realpath(p) != os.path.realpath(os.path.join(vendor, "current", "talos-kit", d)):
            return False
    return True


def follow_all(vendor, cur, lag_of, catch_up):
    """lag_of(agent) says why a folder is behind (or ''); catch_up(agent, why, stops) brings it along, or undoes itself and returns non-zero. One
    folder's problem never stops the others. A stop by signal undoes the folder in hand, or lets an undo that is already running finish, and
    ends the run; the next run goes on from there."""
    rcs = []
    with Stops() as stops:
        folders = last_good_folders()
        for agent in folders + [a for a in app_folder() if a not in folders]:
            if stops.sig:
                break
            if not runs_current(agent, vendor):
                continue
            stops.undoing = False
            try:
                why = lag_of(agent)
                rc = catch_up(agent, why, stops) if why else OK
            except Exception as e:
                warn("talos update: %s: %s" % (agent, e if isinstance(e, Stop) else "unexpected %s: %s" % (type(e).__name__, e)))
                rc = e.code if isinstance(e, Stop) else FAILED
            if rc != OK:
                rcs.append(rc)
                warn("talos update: %s was not brought up to kit release %s. To try again, run in Terminal: talos update --agent '%s'"
                     % (agent, cur, agent))
        if stops.sig:
            warn("talos update: stopped (signal %d); a folder that did not have its turn is as it was" % stops.sig)
    return HALF if HALF in rcs else 128 + stops.sig if stops.sig else FAILED if rcs else OK
