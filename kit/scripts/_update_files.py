"""_update_files.py: the Talos files that live inside the agent folder (a release's agent-files/): copied in by an update, and put back
exactly by the undo of that same update. Python 3.9, standard library only.

The record (`files` in update-journal.json, or in memory for a catch-up) says what each file was BEFORE this update touched it, written down
before the first one is replaced: {"was": "stock"} the old release's copy, {"was": "same"} already the new release's bytes, {"was": "absent"},
or {"was": "edited", "bak": <name>, "sha256": <of it>} the owner's own version, kept next to it. Only a backup named there is ever put back."""
import hashlib
import os
import re
import shutil

from _update_common import HALF, PLUGIN_DIR, Stop, say, unique_bak, warn


def agent_files(release):
    base = os.path.join(release, "agent-files")
    out = []
    for dp, dn, fn in os.walk(base):
        dn.sort()
        for n in sorted(fn):
            out.append(os.path.relpath(os.path.join(dp, n), base).replace(os.sep, "/"))
    return out


def stock(release, rel):
    return os.path.join(release, "agent-files", *rel.split("/"))


def same_bytes(a, b):
    try:
        with open(a, "rb") as x, open(b, "rb") as y:
            return x.read() == y.read()
    except OSError:
        return False


def sha_of(path):
    """The sha256 of a plain file, or None for anything else (missing, a link, a folder, unreadable)."""
    if os.path.islink(path) or not os.path.isfile(path):
        return None
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()
    except OSError:
        return None


def why_not_ours(agent, rel):
    """Why `rel` must not be written, or ''."""
    root = os.path.realpath(agent)
    dst = os.path.join(agent, rel)
    if os.path.commonpath([root, os.path.realpath(os.path.dirname(dst))]) != root:
        return "would leave the agent folder"
    if os.path.islink(dst) or os.path.isdir(dst):
        return "is a link or a folder in your agent folder"
    return ""


def put(src, dst, keep_meta=False):
    """`src`'s bytes at `dst` by atomic replace; with keep_meta its mode and times too (the owner's own version going back)."""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = "%s.tmp.%d" % (dst, os.getpid())
    if keep_meta:
        shutil.copy2(src, tmp)
    else:
        shutil.copyfile(src, tmp)
        os.chmod(tmp, 0o644)
    os.replace(tmp, dst)


def keep_edited(dst, rel, tag, why="differed from the release's copy (you had edited it)"):
    bak = unique_bak(dst, tag)
    shutil.copy2(dst, bak)
    say("  %s %s: your version is kept as %s" % (rel, why, os.path.basename(bak)))
    return bak


def installed_releases(release):
    """The folders of every release installed beside `release` (.../releases/<version>/talos-kit), itself included."""
    base = os.path.dirname(os.path.dirname(release))
    try:
        names = sorted(os.listdir(base))
    except OSError:
        return [release]
    return [os.path.join(base, n, PLUGIN_DIR) for n in names if not n.startswith(".")]


def other_release(new_rel, rel, dst):
    """The folder name (the version) of an installed release whose copy of `rel` has `dst`'s bytes, or None."""
    for r in installed_releases(new_rel):
        if same_bytes(stock(r, rel), dst):
            return os.path.basename(os.path.dirname(r))
    return None


def sync_agent_files(agent, new_rel, old_rel, tag, record=None, save=None):
    """The Talos files inside the agent folder, copied from `new_rel`'s agent-files/, each by atomic replace. A copy the owner edited
    (it differs from `old_rel`'s and from that of every other installed release) is kept as <file>.bak-<tag> first. Nothing is ever deleted. `record` (a dict) is filled with what each
    file was, and `save` called, before any file is replaced: restore_agent_files undoes exactly that."""
    todo = []
    for rel in agent_files(new_rel):
        src, dst = stock(new_rel, rel), os.path.join(agent, rel)
        why = why_not_ours(agent, rel)
        if why:
            warn("talos update: %s %s; left alone" % (rel, why))
            continue
        old = stock(old_rel, rel)
        was = (record or {}).get(rel)
        if was and was["was"] == "same" and not same_bytes(src, dst):
            was = None              # an earlier, killed pass never wrote this one: what is there now is what it was
        if not os.path.exists(dst):
            state = {"was": "absent"}
        elif same_bytes(src, dst):
            state = {"was": "same"}
        elif same_bytes(old, dst):
            state = {"was": "stock"}
        elif other_release(new_rel, rel, dst):
            # Talos's own copy of another installed release (a failed update, or the owner putting an older one back): no backup is made, so the
            # record says which one it was and the undo puts exactly that back
            state = {"was": "release", "from": other_release(new_rel, rel, dst), "sha256": sha_of(dst)}
        elif was and was.get("sha256") and was["sha256"] == sha_of(dst):
            state = was             # an earlier, killed pass kept this very version already
        else:
            bak = keep_edited(dst, rel, tag)
            state = {"was": "edited", "bak": os.path.basename(bak), "sha256": sha_of(bak)}
            if was:
                was.setdefault("later", []).append(state["bak"])
        if record is not None and not was:
            record[rel] = state     # the first pass knows what the file was before the update; a resumed one must not overwrite that
        if state["was"] != "same":
            todo.append((src, dst))
    if save:
        save()
    for src, dst in todo:
        put(src, dst)
    say("  copied %d Talos file%s into the agent folder" % (len(todo), "" if len(todo) == 1 else "s"))


def restore_agent_files(agent, new_rel, old_rel, record, tag):
    """Undo sync_agent_files: every file in `record` is again what it was before the update from `old_rel` to `new_rel`. Safe to run again.
    Returns one plain line for each file that is NOT as it was. A backup goes back only when `record` names it and its bytes are still the
    ones this update kept. Nothing is ever deleted."""
    left, n = [], 0
    try:
        for rel in sorted(record):
            r = record[rel]
            dst = os.path.join(agent, rel)
            left += ["%s: you changed it while the update was running; that version is kept as %s" % (rel, b) for b in r.get("later", [])]
            if r["was"] == "same":
                continue            # never written by this update
            why = why_not_ours(agent, rel)
            if why:
                left.append("%s: it now %s, so it was left alone%s" % (rel, why, "; your version is kept as %s" % r["bak"] if r.get("bak") else ""))
                continue
            src, mine = stock(old_rel, rel), False
            if r["was"] == "edited":
                if sha_of(dst) == r["sha256"]:
                    continue
                bak = os.path.join(os.path.dirname(dst), r["bak"])
                named = os.path.basename(r["bak"]) == r["bak"] and r["bak"].startswith(os.path.basename(dst) + ".bak-")
                if named and r["sha256"] and sha_of(bak) == r["sha256"]:
                    src, mine = bak, True
                else:
                    left.append("%s: your version could not be put back, because the copy kept as %s is missing or has changed. Look for your "
                                "text in that file or in git" % (rel, r["bak"]))
            elif r["was"] == "release":
                if sha_of(dst) == r.get("sha256"):
                    continue            # it is what it was: never written by this update
                rsrc = stock(os.path.join(os.path.dirname(os.path.dirname(new_rel)), r["from"], PLUGIN_DIR), rel)
                if not r.get("sha256") or sha_of(rsrc) != r["sha256"]:
                    left.append("%s: it was a copy of release %s, and that copy is missing or has changed, so it could not be put back; the file was "
                                "left as it is now" % (rel, r.get("from")))
                    continue
                src = rsrc
            elif r["was"] == "absent":
                if not os.path.exists(dst):
                    continue
                if not same_bytes(stock(new_rel, rel), dst) and not same_bytes(stock(old_rel, rel), dst):
                    left.append("%s: it was not in your folder before; it was written while the update was running, so it was left alone" % rel)
                    continue
                left.append("%s: it was not in your folder before; Talos's copy is there now. Delete it if you do not want it" % rel)
            if not mine and not os.path.isfile(src):
                continue            # a file only the new release has: nothing older to put there
            if same_bytes(src, dst) and not mine:
                continue
            if os.path.exists(dst) and not same_bytes(stock(new_rel, rel), dst) and not same_bytes(stock(old_rel, rel), dst):
                b = keep_edited(dst, rel, tag, "was changed while the update was running")
                left.append("%s: you changed it while the update was running; that version is kept as %s" % (rel, os.path.basename(b)))
            put(src, dst, keep_meta=mine)
            n += 1
            if mine:
                say("  %s: your version is back (the copy %s is still there too)" % (rel, r["bak"]))
    except (OSError, KeyError, TypeError, AttributeError) as e:
        raise Stop("the Talos files in the agent folder could not all be put back (%s: %s). Any version of yours that was replaced is next to "
                   "its file as <file>.bak-..." % (type(e).__name__, e), HALF)
    say("  put %d Talos file%s back in the agent folder" % (n, "" if n == 1 else "s"))
    return left


def earlier_backups(agent, new_rel, cur, record):
    """Lines for the Talos files that have a backup <file>.bak-update-<cur> which this run did not make and which holds something else than the file
    does: a run before this one kept the owner's version there (it was killed for good, say, and never undid itself). A backup with the very
    bytes of the file (an earlier run that failed and undid itself put that text back) is not named. Another version's backup is not either."""
    own = set(r.get("bak") for r in record.values()) | set(b for r in record.values() for b in r.get("later", []))
    out = []
    for rel in agent_files(new_rel):
        d, base = os.path.split(os.path.join(agent, rel))
        mine = re.compile(r"^%s(-\d+)?$" % re.escape("%s.bak-update-%s" % (base, cur)))
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        now = sha_of(os.path.join(d, base))
        out += ["%s: an earlier version of yours is also kept as %s; it differs from the file now" % (rel, n)
                for n in names if mine.match(n) and n not in own and (now is None or sha_of(os.path.join(d, n)) != now)]
    return out


def own_backups(agent, record):
    """Lines for the backups this run made of the owner's own versions (record: "edited") and that still exist: after an undo that could not
    finish they are where the owner's text is for certain."""
    out = []
    for rel in sorted(record):
        r = record[rel]
        bak = r.get("bak")
        path = os.path.join(os.path.dirname(os.path.join(agent, rel)), bak or "")
        # a backup with the very bytes of the file is no news: the file is as it was
        if r.get("was") == "edited" and bak and os.path.isfile(path) and sha_of(path) != sha_of(os.path.join(agent, rel)):
            out.append("%s: your version is kept as %s" % (rel, bak))
    return out

