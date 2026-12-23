#!/usr/bin/env python3
"""dream/revert.py [date]: remove exactly the links dream/apply.py added on that night (per applied.json).
A file that is unchanged since apply is restored byte-exact from preimage/; a file edited since has just the
one bullet line removed. Adds a revert row to wiki/_changelog.md (the original row is never deleted) and
renames the ledger to applied.reverted.json. QUEUE.md entries are left alone: tick or delete them yourself.
A note that is not UTF-8 text now is never rewritten: no link is undone in any note and the ledger stays (exit code 1), as for a refused
correction below.

Corrections (ledger `corrections`) are undone first, newest first: a note unchanged since the edit is restored byte for byte from its
backup; a note edited since gets just the new text replaced by the old text; when neither is safe (the new text is gone or there more than
once, the note is not a plain wiki note any more) the note is left alone, one line says why, and the ledger STAYS so a later run can try
again (exit code 1). When any correction is refused nothing else is undone (the links stay), so a rerun never writes a row twice.
A correction record is acted on only with the seal apply.py made for it (the night job can write the ledger, not the seal key), and
only when its old text is inside its new text. A correction that was reverted is never applied again.

  python3 scripts/dream/revert.py 2026-10-28
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402
import verify_corrections as VC  # noqa: E402
from apply import sha  # noqa: E402


def fold(t):
    return str(t).replace("\r\n", "\n")


def record_problem(e, date):
    """Why a ledger correction may NOT be acted on, else "". The record must carry the seal apply.py made (the night job can write the
    ledger but not the key), and its old/new text must be what the record says they were: the old text inside the new text."""
    if not C.corr_seal_ok(date, e):
        return "its record has no valid seal (not written by apply.py on this machine)"
    old_x, new_x = e.get("old_x", e.get("old")), e.get("new_x", e.get("new"))
    if not all(isinstance(x, str) and x for x in (old_x, new_x, e.get("old"), e.get("new"))):
        return "its record has no old or new text"
    if old_x not in new_x or fold(old_x) != fold(e["old"]) or fold(new_x) != fold(e["new"]):
        return "its record does not match itself (the old text is not inside the new text, or differs from what was applied)"
    return ""


def _refuse(e, leave):
    """1 when the refusal stops the revert; 0 when the owner chose to leave it (marked so it is not tried again)."""
    if leave:
        e["left_as_is"] = True
        print("  left correction %s as it is in the note (--leave-refused)" % e.get("id"))
        return 0
    return 1


def revert_corrections(led, run, leave_refused=False):
    """Undo the ledger's corrections in place (each gets `reverted: true` once done). -> (restored byte-exact, put back surgically, refused).
    leave_refused (--leave-refused): a correction that cannot be undone is marked `left_as_is` and left in the note, so the rest of the
    revert (the links) can go ahead; it is never counted as refused again."""
    restored = surgical = refused = 0
    date = os.path.basename(os.path.normpath(run))
    for e in reversed(led.get("corrections") or []):
        if not isinstance(e, dict) or e.get("reverted") or e.get("left_as_is"):
            continue
        f = str(e.get("file") or "")
        bad = record_problem(e, date)
        if bad:
            print("%s: refusing to undo correction %s: %s. Nothing was written for it." % (f, e.get("id"), bad))
            refused += _refuse(e, leave_refused)
            continue
        if not os.path.lexists(os.path.join(C.ROOT, f)):
            print("%s was deleted since; left deleted" % f)
            e["reverted"] = True
            C.history_add("reverted", f, e.get("old"))
            continue
        full = C.plain_note_path(f, VC.target_folders())
        cur = C.read_exact(full) if full else None
        old_x, new_x = e.get("old_x", e.get("old")), e.get("new_x", e.get("new"))
        if cur is None or not old_x or not new_x:
            print("%s: not a plain wiki note we can read any more: left as it is" % f)
            refused += _refuse(e, leave_refused)
            continue
        pre = C.read_exact(os.path.join(run, "preimage", os.path.basename(str(e.get("preimage") or "-"))))
        try:
            if pre is not None and sha(cur) == e.get("after_sha") and sha(pre) == e.get("before_sha"):
                C.write_plain(full, pre)
                restored += 1
            elif cur.count(new_x) == 1:
                C.write_plain(full, cur.replace(new_x, old_x, 1))
                surgical += 1
            elif cur.count(new_x) == 0 and cur.count(old_x) == 1:
                surgical += 1                       # somebody already put the old text back
            else:
                print("%s: cannot undo correction %s safely (the new text is not there exactly once, and the note changed since): "
                      "left as it is" % (f, e.get("id")))
                refused += _refuse(e, leave_refused)
                continue
        except OSError as ex:
            print("%s: could not write (%s): left as it is" % (f, ex.strerror or type(ex).__name__))
            refused += _refuse(e, leave_refused)
            continue
        e["reverted"] = True
        C.history_add("reverted", f, e.get("old"))
    return restored, surgical, refused


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("date", nargs="?", default=None)
    ap.add_argument("--leave-refused", action="store_true",
                    help="leave a correction that cannot be undone safely in the note, and undo the rest")
    a = ap.parse_args(argv)
    date = a.date or C.today()
    run = C.run_dir(date)
    led = C.jload(os.path.join(run, "applied.json"))
    if not led:
        print("no applied.json for %s" % date)
        return 1
    removed = restored = missing = 0
    c_restored, c_surgical, c_refused = revert_corrections(led, run, a.leave_refused)
    by_file = {}
    for e in led.get("applied", []):
        by_file.setdefault(e["file"], []).append(e)
    unreadable = [f for f in by_file if os.path.isfile(os.path.join(C.ROOT, f)) and C.read_exact(os.path.join(C.ROOT, f)) is None]
    for f in unreadable:
        print("%s %s: left as it is. Save it as UTF-8 and run this again to take the link out." % (f, C.NOT_UTF8) if not a.leave_refused else
              "%s %s: left as it is, with the link in it (--leave-refused)" % (f, C.NOT_UTF8))
    if c_refused or (unreadable and not a.leave_refused):
        # Simplest safe choice: when any correction or note is refused, NOTHING else is undone (the links stay, no links row is written). The
        # corrections that were undone are marked in the ledger, which is kept, so a rerun skips them and cannot write their row twice.
        if c_restored + c_surgical:
            C.changelog_add("| %s | **Dream cycle revert %s.** Undid %d corrections `scripts/dream/apply.py` made on %s. |" %
                            (C.today(), date, c_restored + c_surgical, date))
        C.jdump(led, os.path.join(run, "applied.json"))
        print("dream revert %s: corrections: restored %d (byte-exact), put back %d, refused %d. NOT finished: the links were not touched and "
              "the ledger is kept; fix what is listed above and run this again, or run it with --leave-refused to leave those in the note and undo the rest." % (date, c_restored, c_surgical, c_refused))
        return 1
    left = 0
    for f, es in by_file.items():
        path = os.path.join(C.ROOT, f)
        if not os.path.isfile(path):
            print("%s was deleted since; left deleted" % f)
            missing += len(es)
            continue
        cur = C.read_exact(path)
        if cur is None:                     # listed above
            left += len(es)
            continue
        found = cur
        # a backup is used only when it is the note as it was before the first dream edit (its recorded sha); the last name is the one
        # older runs used, which two different notes could share
        names = [e.get("preimage") for e in es if e.get("preimage")] + [f.replace("/", "__")]
        pre = None
        for n in names:
            cand = C.read_exact(os.path.join(run, "preimage", n))
            if cand is not None and sha(cand) == es[0].get("before_sha"):
                pre = cand
                break
        if pre is not None and sha(cur) == es[-1]["after_sha"]:
            C.write(path, pre)
            restored += len(es)
            continue
        for e in reversed(es):
            lines = C.fold_endings(cur).split("\n")
            idx = [i for i, l in enumerate(lines) if l == e["bullet"]]
            if not idx:
                missing += 1
                if sha(cur) != es[0].get("before_sha"):
                    print("%s is not as the dream left it and not as it was before (edited since, or a write was cut short): "
                          "left as it is. The backup copy, if any, is in %s" % (f, os.path.join(run, "preimage")))
                continue
            del lines[idx[-1]]
            cur = C.edit_lines(cur, lambda t: "\n".join(lines))
            if e.get("created_section"):
                cur = C.edit_lines(cur, lambda t: re.sub(r"\n*## Related\n+(?=(##\s|<!--|\Z))", "\n\n", t, count=1))
            removed += 1
        if cur != found:
            C.write(path, cur)
    if c_restored + c_surgical:
        C.changelog_add("| %s | **Dream cycle revert %s.** Undid %d corrections `scripts/dream/apply.py` made on %s. |" %
                        (C.today(), date, c_restored + c_surgical, date))
    if len(led.get("applied") or []) > left:
        C.changelog_add("| %s | **Dream cycle revert %s.** Removed the %d links `scripts/dream/apply.py` added on %s "
                        "(ledger kept as `applied.reverted.json`). |" % (C.today(), date, len(led["applied"]) - left, date))
    extra = (", corrections: restored %d (byte-exact), put back %d, refused %d" % (c_restored, c_surgical, c_refused)
             if led.get("corrections") else "") + (", left %d" % left if left else "")
    os.rename(os.path.join(run, "applied.json"), os.path.join(run, "applied.reverted.json"))
    print("dream revert %s: restored %d (byte-exact), removed %d, already gone %d%s" % (date, restored, removed, missing, extra))
    return 0


if __name__ == "__main__":
    sys.exit(main())
