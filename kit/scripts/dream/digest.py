#!/usr/bin/env python3
"""dream/digest.py [date]: one line summarising a night. Writes memory/dream/<date>/digest.txt and prints it.
Sends nothing anywhere. Reads <run>/applied.json, verified.json, judged.json, collect.json and run.json."""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402


HOLD_WORDS = (("gone", "note gone"), ("frozen", "note archived or replaced"), ("quote", "quote no longer in the note"),
              ("other", "note not readable"))


def short(v):
    s = re.sub(r"\[\[|\]\]", "", C.norm(v.get("claim") or v.get("from") or ""))
    return (s[:48].rsplit(" ", 1)[0] if len(s) > 48 else s) or str(v.get("from"))


def plural(n, word):
    return "%d %s%s" % (n, word, "" if n == 1 else ("es" if word.endswith("ch") else "s"))


def gap_verdicts(run, jud):
    """The judge's verdicts on the weak searches handed to this run (gaps.json lists them). -> (exists, missing, unclear), each a
    list of short query names. "exists" counts only when its quote, 15+ characters, is verbatim in the wiki note it names
    (checked here, whitespace and quote marks aside); otherwise it is downgraded to "unclear". A private or personal note is never
    opened. The judge's own words are never printed, only the search."""
    try:
        ex, miss, unc = [], [], []
        gaps = C.jload(os.path.join(run, "gaps.json"), {}) or {}
        searches = gaps.get("searches", []) if isinstance(gaps, dict) else []
        asked = {g.get("id"): g for g in searches if isinstance(g, dict) and _id_ok(g.get("id"))}
        items = jud.get("gaps") if isinstance(jud, dict) else None
        if not isinstance(items, list):
            return ex, miss, unc
        for g in items:
            try:                           # one bad item costs only itself
                if not isinstance(g, dict) or not _id_ok(g.get("id")):
                    continue
                src = asked.get(g.get("id"))
                if not src:
                    continue
                name = C.norm(str(src.get("query", "")))[:40]
                verdict = g.get("verdict")
                if verdict == "exists":
                    quote = C.norm(str(g.get("quote") or ""))
                    text = C.readable_text(str(g.get("note") or ""), wiki_only=True)
                    if len(quote) >= 15 and text is not None and quote in C.norm(text):
                        ex.append(name)
                    else:
                        unc.append(name)
                elif verdict == "missing":
                    miss.append(name)
                else:
                    unc.append(name)
            except Exception:
                continue
        return ex, miss, unc
    except Exception:                  # the judge's file is model output: whatever is wrong with it, the digest still gets built
        return [], [], []


def _id_ok(v):
    return isinstance(v, (str, int)) and not isinstance(v, bool)


def build(run):
    coll = C.jload(os.path.join(run, "collect.json"), {}) or {}
    led = C.jload(os.path.join(run, "applied.json"), {}) or {}
    ver = C.jload(os.path.join(run, "verified.json"), []) or []
    jud = C.jload(os.path.join(run, "judged.json"), []) or []
    jud_raw = jud
    jud = jud.get("judgements", []) if isinstance(jud, dict) else jud
    acc = {j.get("id") for j in jud if isinstance(j, dict) and str(j.get("decision", "")).lower() == "accept"}
    meta = C.jload(os.path.join(run, "run.json"), {}) or {}
    n_links = len(led.get("applied", []))
    fixed = {str(e.get("id")) for e in led.get("corrections", []) if isinstance(e, dict)}
    q = [v for v in ver if v.get("id") in acc - fixed and v.get("type") != "link"]
    parts = []
    if n_links:
        parts.append(plural(n_links, "link") + " added")
    n_corr = len([e for e in led.get("corrections", []) if isinstance(e, dict)])
    if n_corr:
        parts.append(plural(n_corr, "correction") + " applied")
    stale = [v for v in q if v["type"] in ("stale-fact", "flattened-date")]
    if stale:
        parts.append("%s queued (%s)" % (plural(len(stale), "stale fact"), "; ".join(short(v) for v in stale[:2])))
    for t in ("contradiction", "supersession"):
        n = sum(1 for v in q if v["type"] == t)
        if n:
            parts.append("%s queued" % plural(n, t))
    ex, miss, unc = gap_verdicts(run, jud_raw)
    if ex:
        parts.append("%s already answered by a note (%s)" % (plural(len(ex), "weak search"), "; ".join(ex[:2])))
    if miss:
        parts.append("%s nothing on file (%s)" % (plural(len(miss), "gap"), "; ".join(miss[:2])))
    if unc:
        parts.append("%s left open (%s)" % (plural(len(unc), "weak search"), "; ".join(unc[:2])))
    held = [h for h in led.get("held", []) if isinstance(h, dict)]
    if held:
        why = []
        for code, words in HOLD_WORDS:
            n = sum(1 for h in held if (h.get("code") if h.get("code") in dict(HOLD_WORDS) else "other") == code)
            if n:
                why.append("%s %d" % (words, n))
        parts.append("%d held back: %s" % (len(held), ", ".join(why)))
    cleared = led.get("rechecked", 0)
    if cleared:
        parts.append("%s cleared from the queue" % plural(cleared, "old item"))
    over = sum(1 for e in led.get("queued", []) if e.get("type") == "link")
    if over:
        parts.append("%s queued%s" % (plural(over, "link"), " (queue-only mode)" if led.get("queue_only") else ""))
    bad = sum(1 for e in led.get("skipped", []) if isinstance(e, dict) and e.get("code") == "not-utf8")
    if bad:
        parts.append("%s not added (note not saved as UTF-8 text)" % plural(bad, "link"))
    if not parts:
        parts.append("quiet night, %d notes scanned, nothing worth acting on" % coll.get("note_count", 0) if coll else "no run data")
    line = "Dream: " + ", ".join(parts)
    if meta.get("ceiling_hit"):
        line += " [cost ceiling hit, partial run]"
    if meta.get("note"):
        line += " [%s]" % meta["note"]
    return line + ("." if not line.endswith((".", "]")) else "")


def main(argv=None):
    date = (argv if argv is not None else sys.argv[1:] or [C.today()])
    date = date[0] if date else C.today()
    run = C.run_dir(date)
    if os.environ.get("CHRONOS_DREAM_FAILED") == "1":
        # Never turn a prior collection into a quiet night, or replace an applied night's records.
        line = "The overnight check couldn't gather your notes."
        print(line)
        if not os.path.exists(os.path.join(run, "applied.json")):
            C.jdump({"note": "collect failed"}, os.path.join(run, "run.json"))
            C.write(os.path.join(run, "digest.txt"), line + "\n")
        return 1
    line = build(run)
    C.write(os.path.join(run, "digest.txt"), line + "\n")
    print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
