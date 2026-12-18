#!/usr/bin/env python3
"""old-clone-repoint.py: part of moving an UNCHANGED old Chronos clone onto apps/chronos (see old-clone.sh, which calls this).

A setting of the owner's (config.json: notify and the like; jobs.json: a command or script path) may name a file inside the old clone. When
the same relative file is in the checkout's apps/chronos with identical bytes, the setting is pointed at the copy that RUNS (TARGET: the
checkout itself, or ~/.local/share/chronos where a Mac keeps a copy of a Desktop, Documents or Downloads checkout), so the old clone can
go. A path that cannot be pointed this way (the file is not shipped, differs, or the path is not a file) is left exactly as it is.

    old-clone-repoint.py OLD_CLONE SHIPPED TARGET SETTINGS_FILE...

The clone is recognised by its absolute path and by the two spellings of a path under the home folder (~/... and $HOME/...), each only at
the start of a path (not inside another path such as /mnt/backup/...). Each changed file is backed up first (<file>.bak-<timestamp>,
beside it) and rewritten atomically (temp file, then rename), keys in their original order, indentation as the original. Any failure puts
every file back from its backup and exits 1 (nothing half-written). Exit 0 means: nothing needed, or everything that could be
repointed was. It prints nothing on success and one plain reason on failure.
With CHRONOS_TEST_MODE=1 only, CHRONOS_REPOINT_TEST_FAIL=after-first-write fails after the first file was written (to test the restore).
"""
import filecmp
import json
import os
import re
import shutil
import sys
import time


def indent_of(text):
    m = re.search(r"^([ \t]+)\S", text, re.M)
    if not m:
        return 2
    ws = m.group(1)
    return "\t" if ws.startswith("\t") else len(ws)


def main(argv):
    if len(argv) < 5:
        print("usage: old-clone-repoint.py OLD SHIPPED TARGET FILE...", file=sys.stderr)
        return 2
    old, shipped, target = argv[1].rstrip("/"), argv[2].rstrip("/"), argv[3].rstrip("/")
    spellings = [old]
    home = os.environ.get("HOME", "").rstrip("/")
    if home and old.startswith(home + "/"):
        rest = old[len(home):]
        spellings += ["~" + rest, "$HOME" + rest]
    pat = re.compile(r"(?<![\w/.~$-])(?:%s)(/[^\s'\"`;|&()<>]*)" % "|".join(re.escape(s) for s in spellings))

    def fix_string(s):
        def one(m):
            rel = m.group(1)[1:]
            if not rel or ".." in rel.split("/"):
                return m.group(0)
            a, b = os.path.join(old, rel), os.path.join(shipped, rel)
            try:
                if os.path.isfile(a) and os.path.isfile(b) and filecmp.cmp(a, b, shallow=False):
                    return os.path.join(target, rel)
            except OSError:
                pass
            return m.group(0)
        return pat.sub(one, s)

    def walk(o):
        if isinstance(o, str):
            return fix_string(o)
        if isinstance(o, list):
            return [walk(x) for x in o]
        if isinstance(o, dict):
            return {k: walk(v) for k, v in o.items()}
        return o

    plan = []
    for path in argv[4:]:
        if not os.path.isfile(path):
            continue
        try:
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            data = json.loads(text)
        except (OSError, ValueError):
            continue
        fixed = walk(data)
        if fixed != data:
            plan.append((path, text, fixed))
    if not plan:
        return 0
    stamp = time.strftime("%Y%m%d%H%M%S")
    done = []   # (path, its backup)
    try:
        for path, text, fixed in plan:
            backup = "%s.bak-%s" % (path, stamp)
            shutil.copy2(path, backup)
            done.append((path, backup))
        for n, (path, text, fixed) in enumerate(plan):
            out = json.dumps(fixed, indent=indent_of(text), ensure_ascii=False)
            if text.endswith("\n"):
                out += "\n"
            tmp = "%s.tmp.%d" % (path, os.getpid())
            try:
                with open(tmp, "w", encoding="utf-8") as fh:
                    fh.write(out)
                os.chmod(tmp, os.stat(path).st_mode & 0o777)
                os.replace(tmp, path)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
            if n == 0 and os.environ.get("CHRONOS_TEST_MODE") == "1" and os.environ.get("CHRONOS_REPOINT_TEST_FAIL") == "after-first-write":
                raise OSError("test failure after the first write")
    except Exception as e:  # noqa: BLE001 - every failure restores
        for path, backup in done:
            try:
                tmp = "%s.tmp.%d" % (path, os.getpid())
                shutil.copy2(backup, tmp)
                os.replace(tmp, path)
            except OSError:
                pass
        print("the settings could not be updated (%s)" % e, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
