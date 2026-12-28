#!/usr/bin/env python3
"""dream/apply.py: step 4. NO LLM. The only code in the dream cycle that writes into wiki/.

Applies type=link proposals the judge accepted (max 15 a night) into the from-note's `## Related`
(`- [[to]] - context (dream <date>)`), de-duplicated, ABOVE any <!-- TIMELINE:APPEND-ONLY --> separator. Links
and optional checked corrections only, no frontmatter edits. Ledger: <run>/applied.json, plus preimage/ copies for a byte-exact undo.
Every other accepted item (and links over the cap) is appended to memory/dream/QUEUE.md with its quotes, file:line
and a proposed action. If the file memory/dream/QUEUE-ONLY exists, links are queued too and nothing is applied.
One row is added to wiki/_changelog.md when links were applied.

  python3 scripts/dream/apply.py                       # today's run
  python3 scripts/dream/apply.py memory/dream/2026-10-28 --max 15 [--dry-run]

apply.py refuses unless verified.json carries the seal verify_quotes.py put in verify-summary.json (an HMAC with a
key kept outside the agent folder), so a proposal can only get here by passing the quote check.
Inputs in the run dir: verified.json (verify_quotes.py) and judged.json
  ({"judgements":[{"id":"p-0001","decision":"accept|reject","reason":"..."}], "spotcheck":[...]} or a bare list).
"""
import argparse
import hashlib
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402
import recheck_queue as RQ  # noqa: E402
import verify_corrections as VC  # noqa: E402
import verify_quotes as vq  # noqa: E402

MAX_LINKS = 15
MAX_CORRECTIONS = 5
ACTIONS = {
    "contradiction": "Decide which statement is current; then correct the stale one, or mark that note `status: superseded` with `superseded_by:`.",
    "supersession": "Add `status: superseded` and `superseded_by: [[{to}]]` to the frontmatter of the OLD note (body untouched, never deleted).",
    "stale-fact": "Check the primary source; if stale, add a dated correction (never rewrite a timeline entry).",
    "flattened-date": "Restore the date or 'ongoing' qualifier the source had; keep the original wording in the timeline.",
    "stale-fact-line": "Only the quoted line (A) of [[{from}]] is outdated: add a dated correction after THAT line pointing to [[{to}]] (old text kept). Do NOT mark the whole note superseded.",
    "correction": "Check the evidence; to apply, replace the old text with the new text (the old text stays inside it). Applied by itself only when corrections are switched on.",
    "link": "Add `- [[{to}]]` to `## Related` of [[{from}]] (not applied: over the nightly cap, or queue-only mode).",
}


def sha(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:16]


def preimage_name(rel):
    """The undo copy's file name for a note path: reversible, and two different paths never give the same name."""
    return rel.replace("%", "%25").replace("/", "%2F")


def insert_related(s, bullet):
    """(new_text, created_section). The bullet goes at the end of the last `## Related`, above any timeline."""
    cut = len(s)
    mi = s.find(C.TIMELINE_MARK)
    if mi >= 0:
        cut = mi
        heads = list(re.finditer(r"(?m)^##\s+.*$", s[:mi]))
        if heads and re.match(r"##\s+Timeline\b", heads[-1].group(0)):
            cut = heads[-1].start()
    pre, post = s[:cut], s[cut:]
    rel = list(re.finditer(r"(?m)^##\s+Related\b[^\n]*$", pre))
    if rel:
        start = rel[-1].end()
        nxt = re.search(r"(?m)^##\s+", pre[start:])
        end = start + nxt.start() if nxt else len(pre)
        before, sec, after = pre[:start], pre[start:end], pre[end:]
        sec2 = sec.rstrip("\n") + "\n" + bullet
        sec2 += "\n\n" if (after or post) else "\n"
        return before + sec2 + after + post, False
    pre2 = pre.rstrip("\n") + "\n\n## Related\n" + bullet + ("\n\n" if post else "\n")
    return pre2 + post, True


def clean_ctx(txt):
    t = re.sub(r"\[\[|\]\]|\|", "", str(txt or "")).replace("\n", " ")
    t = re.sub(r"\s+", " ", t).strip().rstrip(".")
    return (t[:150].rsplit(" ", 1)[0] if len(t) > 150 else t) or "related"


def has_link(s, to):
    return bool(re.search(r"\[\[" + re.escape(to) + r"(\||\]|#)", s))


def frozen(s):
    """Text-only form of the one frozen rule (common.is_frozen): a status word, or a note that says confidential or archived."""
    return C.is_frozen("", s)


def to_line_level(v):
    """A supersession marks a WHOLE note replaced, which is right only when the extractor says scope="note". Otherwise (line, or no
    scope at all) it is queued as a stale fact about the one quoted line. The queue key keeps the ORIGINAL type, so an item queued
    before this change is still recognised. -> (item, converted)."""
    if v.get("type") != "supersession" or str(v.get("scope", "")).strip().lower() == "note":
        return v, False
    w = dict(v)
    w["type"], w["orig_type"] = "stale-fact", "supersession"
    w["claim"] = "(line-level) " + str(v.get("claim") or v.get("why") or "")
    return w, True


def judged_map(path):
    """id -> judgement; None when the judge's file is missing or unreadable (an empty list is a real answer)."""
    d = C.jload(path, None)
    items = d.get("judgements") if isinstance(d, dict) else d
    if not isinstance(items, list):
        return None
    return {str(j.get("id")): j for j in items if isinstance(j, dict)}


def stale_gate(v):
    """Queue-time check for a non-link item. -> None to queue it, or (code, reason) to HOLD it (it is then not queued; tomorrow's run
    sees the note as it is). The note is found by the same rule verify_quotes used when it checked the quote (every file under wiki/
    counts, `_` files, indexes and the archive too). Held only when the note is gone, is now frozen, or no longer holds the quoted
    text. A path that rule refuses (private, outside the folder) is never opened and is held as "other". Reads only."""
    res, why = vq.resolve(str(v.get("file_from") or ""))
    if not res:
        if why == "file-missing":
            return "gone", "note gone"
        return "other", "note not readable"
    text = C.read(res[0])
    if C.is_frozen(res[1], text):
        return "frozen", "note archived, replaced or frozen"
    q = v.get("quote_from", "")
    if RQ.checkable(q) and not vq.find_quote(q, text)[0]:
        return "quote", "quote no longer in the note"
    return None


def queue_entry(v, j, date, why):
    key = sha("%s|%s|%s|%s" % (v.get("orig_type") or v.get("type"), v.get("from"), v.get("to"), C.norm(v.get("quote_from", ""))[:60]))
    L = ["- [ ] **%s** (%s, %s): %s  <!-- dq:%s -->" % (v["type"], v["id"], date, C.norm(v.get("claim") or v.get("why") or "")[:300], key)]
    L.append("  - from: [[%s]]" % v.get("from") + (" -> [[%s]]" % v.get("to") if v.get("to") else "") + ("  (%s)" % why if why else ""))
    L.append('  - quote A (%s:%s): "%s"' % (v.get("file_from"), v.get("line_from") or "?", C.norm(v.get("quote_from", ""))[:400]))
    if v.get("quote_to"):
        L.append('  - quote B (%s:%s): "%s"' % (v.get("file_to"), v.get("line_to") or "?", C.norm(v.get("quote_to", ""))[:400]))
    if j and j.get("reason"):
        L.append("  - judge: " + C.norm(j["reason"])[:240])
    L.append("  - proposed action: " + ACTIONS.get("stale-fact-line" if v.get("orig_type") else v["type"], "Review.").format(to=v.get("to", ""), **{"from": v.get("from", "")}))
    return key, "\n".join(L)


def corr_queue_entry(c, date, why):
    """-> (key, text). The lines recheck_queue reads: quote A is the old text in the note, quote B the evidence, and an `old:` line."""
    key = sha("correction|%s|%s" % (c["target_path"], C.norm(c["old"])[:120]))
    cid = re.sub(r"[,)\s]+", "-", str(c["id"]))
    L = ["- [ ] **correction** (%s, %s): %s  <!-- dq:%s -->" % (cid, date, C.norm(c.get("reason") or "")[:300], key),
         "  - from: [[%s]]  (%s)" % (os.path.basename(c["target_path"])[:-3], why),
         '  - quote A (%s:%s): "%s"' % (c["target_path"], c.get("line") or "?", C.norm(c["old"])[:400]),
         '  - quote B (%s:?): "%s"' % (c["evidence_path"], C.norm(c["evidence_quote"])[:400]),
         '  - old: "%s"' % C.norm(c["old"])[:600], '  - new: "%s"' % C.norm(c["new"])[:600],
         "  - evidence date: %s, confidence: %s" % (c["evidence_date"], c["confidence"]),
         "  - proposed action: " + ACTIONS["correction"]]
    return key, "\n".join(L)


def _one(c, run, date, dry, cap, flag_on, earlier, nf, applied, queued, skipped, on_entry):
    """One correction of process_corrections: queue it, skip it, or apply it (appends to the three lists)."""
    why = None
    if c["confidence"] != "high":
        why = "confidence medium"
    elif not flag_on:
        why = "corrections are switched off"
    elif len(applied) >= cap:
        why = "over nightly correction cap"
    elif not dry and C.seal_key() is None:
        why = "no seal key (the state folder is not writable)"
    if why:
        queued.append(corr_queue_entry(c, date, why))
        skipped.append({"id": c["id"], "reason": why, "queued": True})
        return
    c2, bad = VC.verify_one(c, nf, earlier)             # once more, right before the edit (an earlier edit tonight may matter)
    text = C.read_exact(os.path.join(C.ROOT, c2["target_path"])) if c2 else None
    if c2 is None or text is None:
        skipped.append({"id": c["id"], "reason": "re-check: %s" % (bad or "unreadable")})
        return
    old_x, new_x = c2["old"], c2["new"]
    if "\r\n" in text:                                   # a CRLF note gets CRLF text
        old_x = old_x if "\r" in old_x else old_x.replace("\n", "\r\n")
        new_x = new_x if "\r" in new_x else new_x.replace("\n", "\r\n")
    if text.count(old_x) != 1:
        skipped.append({"id": c["id"], "reason": "re-check: the old text is not in the note exactly once"})
        return
    new_text = text.replace(old_x, new_x, 1)
    cid = re.sub(r"[^A-Za-z0-9._-]+", "-", str(c2["id"]))
    entry = {"id": c2["id"], "file": c2["target_path"], "old": c2["old"], "new": c2["new"], "old_x": old_x, "new_x": new_x,
             "evidence_path": c2["evidence_path"], "evidence_date": c2["evidence_date"], "before_sha": sha(text),
             "after_sha": sha(new_text), "preimage": "corr__%s__%s" % (cid, preimage_name(c2["target_path"]))}
    if not dry:
        entry["seal"] = C.corr_seal(date, entry)        # revert acts only on a record carrying this (the night job cannot make one)
    applied.append(entry)
    if dry:
        return
    try:
        C.write(os.path.join(run, "preimage", entry["preimage"]), text)
        if on_entry:
            on_entry(applied)
        C.write_plain(os.path.join(C.ROOT, c2["target_path"]), new_text)
    except Exception as e:
        applied.pop()
        if on_entry:
            on_entry(applied)
        skipped.append({"id": c["id"], "reason": "not written: %s" % (getattr(e, "strerror", None) or type(e).__name__)})
        return
    C.history_add("applied", entry["file"], entry["old"])


def matches_finding(c, accepted):
    """The automatic proposal must use the two quotes the script verified and the judge accepted."""
    if not isinstance(c, dict) or not isinstance(c.get("id"), str):
        return False
    v = accepted.get(c["id"])
    if not v or v["type"] != "stale-fact" or not v.get("quote_to"):
        return False
    if any(c.get(key) != v.get(field) for key, field in (("target_path", "file_from"), ("old", "quote_from"),
                                                         ("evidence_path", "file_to"), ("evidence_quote", "quote_to"))):
        return False
    date, new = c.get("evidence_date"), c.get("new")
    if not isinstance(date, str) or not isinstance(new, str) or not new.startswith(c["old"]):
        return False
    added = new[len(c["old"]):]
    return (date in added and len(added) <= 200 and len(added.splitlines()) == 1
            and (date in v["quote_to"] or date in os.path.basename(v["file_to"])))


def process_corrections(run, date, dry=False, cap=None, flag_path=None, on_entry=None, accepted=None):
    """Prose corrections (<run>/corrections-verified.json when verify_corrections.py ran, else <run>/corrections.json). Every one is
    checked again NOW against the notes as they are (verify_corrections.verify_all), whatever file it came from. A correction is applied
    only when ALL hold: the switch file exists (default: it does not), its confidence is high, it passes the check, and fewer than `cap`
    (default 5, setting `corrections.cap`) were applied tonight. The rest that passed are QUEUED (returned as (key, text)); one that
    fails the check is not queued. For each applied one the undo copy goes down, then `on_entry(applied)` writes the ledger, and only
    then the note is replaced (atomic, never through a link, line endings kept). A write that fails is taken back out of the ledger.
    -> (applied entries, queue entries, skipped [{id, reason}]). `dry`: nothing is written."""
    vf = os.path.join(run, "corrections-verified.json")
    items = C.jload(vf, None) if os.path.isfile(vf) else VC.load_items(run)
    if not isinstance(items, list) or not items:
        return [], [], []
    if accepted is not None:
        items = [c for c in items if matches_finding(c, accepted)][:3]
    cap = C.dream_config()["corrections"]["cap"] if cap is None else cap
    flag_on = not os.path.exists(C.QUEUE_ONLY) and os.path.isfile(flag_path or C.corrections_flag())
    earlier = C.earlier_corrections(run)
    ok, dropped = VC.verify_all(items, earlier)
    skipped = [{"id": d["id"], "reason": d["drop_reason"]} for d in dropped]
    applied, queued, nf = [], [], C.NameFilter()
    for c in ok:
        try:
            _one(c, run, date, dry, cap, flag_on, earlier, nf, applied, queued, skipped, on_entry)
        except Exception as e:      # one bad item is skipped with its reason; what was already applied stays in the ledger
            skipped.append({"id": str(c.get("id")) if isinstance(c, dict) else "-", "reason": "error: %s" % type(e).__name__})
    return applied, queued, skipped


def main(argv=None):
    lock = C.QueueLock(C.QUEUE)         # held from the queue recheck to the append, so two runs never rewrite the queue together
    try:
        return _main(argv, lock)
    finally:
        lock.release()


def _main(argv, lock):
    ap = argparse.ArgumentParser()
    ap.add_argument("run_dir", nargs="?", default=None)
    ap.add_argument("--max", type=int, default=MAX_LINKS)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--max-corrections", type=int, default=None, help="cap on corrections applied tonight (default: the setting, 5)")
    ap.add_argument("--unsealed", action="store_true", help="skip the seal check (hand-made verified.json; humans only)")
    a = ap.parse_args(argv)
    run = os.path.abspath(a.run_dir) if a.run_dir else C.run_dir()
    date = os.path.basename(run.rstrip("/"))
    ledger_p = os.path.join(run, "applied.json")
    if os.path.exists(ledger_p) and not a.force and not a.dry_run:
        print("already applied for %s (applied.json exists); use revert.py first or --force" % date)
        return 1
    if not a.unsealed and not C.seal_ok(run):
        print("refusing: %s/verified.json is not the file verify_quotes.py wrote (missing or wrong seal). "
              "Re-run verify_quotes.py. Nothing was changed." % date)
        return 1
    queue_only = os.path.exists(C.QUEUE_ONLY)
    ver = C.jload(os.path.join(run, "verified.json"), [])
    jm = judged_map(os.path.join(run, "judged.json"))
    if jm is None:
        print("The judge step did not finish, so nothing was changed. (No usable judged.json for %s.)" % date)
        return 1
    rechecked = 0
    if not a.dry_run:
        lock.take()
    try:                    # the open items already in the queue are looked at again first; this only ever drops items
        rechecked = len(RQ.recheck_file(C.QUEUE, date, dry=a.dry_run, lock=lock))
        if rechecked:
            print("recheck_queue: %s %d old queue item(s) (see QUEUE-cleared-%s.md)" % ("would clear" if a.dry_run else "cleared", rechecked, date))
    except Exception as e:
        print("recheck_queue skipped: %s: %s" % (type(e).__name__, str(e)[:120]))
    slugs = C.wiki_slugs()
    nf = C.NameFilter()
    applied, skipped, queued, rejected, held = [], [], [], [], []
    prior, prior_corr, corr_cur = [], [], []
    # undo entries of an earlier run of this night (only with --force): kept, never dropped
    if os.path.exists(ledger_p) and not a.dry_run:
        old = C.jload(ledger_p)
        if isinstance(old, dict) and isinstance(old.get("applied"), list):
            prior = old["applied"]
            prior_corr = old["corrections"] if isinstance(old.get("corrections"), list) else []
        else:
            os.replace(ledger_p, os.path.join(run, "applied.unreadable-%d.json" % int(time.time())))
    pdir = os.path.join(run, "preimage")

    def ledger():
        d = {"date": date, "max": a.max, "queue_only": queue_only, "applied": prior + applied, "skipped": skipped,
                "rejected": rejected, "held": held, "rechecked": rechecked, "queued": [{"id": v["id"], "type": v["type"]} for v, _, _ in queued]}
        if prior_corr + corr_cur:
            d["corrections"] = prior_corr + corr_cur
        return d

    def on_corr(entries):
        corr_cur[:] = entries
        C.jdump(ledger(), ledger_p)

    wiki_real = os.path.realpath(C.WIKI)
    for v in ver:
        j = jm.get(v["id"])
        if not j or str(j.get("decision", "")).lower() != "accept":
            rejected.append({"id": v["id"], "type": v["type"], "reason": (j or {}).get("reason", "no judgment")})
            continue
        if v["type"] != "link":
            why_held = stale_gate(v)
            if why_held:
                held.append({"id": v["id"], "type": v["type"], "code": why_held[0], "reason": why_held[1]})
            else:
                queued.append((to_line_level(v)[0], j, ""))
            continue
        if queue_only:
            queued.append((v, j, "queue-only mode"))
            continue
        fs, ts = slugs.get(v.get("from"), []), slugs.get(v.get("to"), [])
        if len(fs) != 1 or len(ts) != 1 or v["from"] == v["to"]:
            skipped.append({"id": v["id"], "reason": "slug missing/ambiguous"})
            continue
        path = fs[0]
        if C.is_private_note(ts[0]):
            skipped.append({"id": v["id"], "reason": "link target is a private note"})       # never name a confidential or archived note in another note
            continue
        rp = os.path.realpath(path)
        if (not rp.startswith(wiki_real + os.sep) or C.is_personal_path(path) or os.path.basename(path).startswith("_")
                or not C.allowed_input(C.rel(path))):
            skipped.append({"id": v["id"], "reason": "not an ordinary wiki note"})
            continue
        ctx = clean_ctx(v.get("why") or v.get("claim"))
        if nf.hits(ctx) or nf.hits(v["to"]) or nf.hits(v["from"]):
            skipped.append({"id": v["id"], "reason": "personal-name in context"})
            continue
        s = C.read_exact(path)              # the note and its undo copy are written from this, so it has to be the note's exact text
        if C.is_frozen(C.rel(path), C.read(path) if s is None else C.fold_endings(s)):
            skipped.append({"id": v["id"], "reason": "note is superseded/archived"})
            continue
        if s is None:
            skipped.append({"id": v["id"], "code": "not-utf8", "file": C.rel(path), "reason": "note " + C.NOT_UTF8})
            print("%s %s, so the link to [[%s]] was not added and the note was left as it is. Save the note as UTF-8 to let it get links."
                  % (C.rel(path), C.NOT_UTF8, v["to"]))
            continue
        if has_link(s, v["to"]):
            skipped.append({"id": v["id"], "reason": "dup"})
            continue
        if len(applied) >= a.max:
            queued.append((v, j, "over nightly cap"))
            continue
        bullet = "- [[%s]] - %s (dream %s)" % (v["to"], ctx, date)
        created = insert_related(C.fold_endings(s), bullet)[1]
        s2 = C.edit_lines(s, lambda t: insert_related(t, bullet)[0])
        if a.dry_run:
            applied.append({"id": v["id"], "from": v["from"], "to": v["to"], "bullet": bullet})
            continue
        # the undo copy and the ledger entry go down first; only then is the note itself written
        pname = preimage_name(C.rel(path))
        pp = os.path.join(pdir, pname)
        if not os.path.exists(pp) or not any(e.get("file") == C.rel(path) for e in prior + applied):
            C.write(pp, s)                  # (an older half-written copy with no ledger entry behind it is replaced)
        applied.append({"id": v["id"], "from": v["from"], "to": v["to"], "file": C.rel(path), "bullet": bullet,
                        "created_section": created, "before_sha": sha(s), "after_sha": sha(s2), "preimage": pname})
        C.jdump(ledger(), ledger_p)
        C.write(path, s2)
    corr_new, corr_skipped, corr_err = [], [], None
    cap = C.dream_config()["corrections"]["cap"] if a.max_corrections is None else a.max_corrections
    cap = max(0, cap - len(prior_corr))         # the cap is for the night, not for one run: a --force rerun gets what is left
    try:
        accepted = None if a.unsealed else {v["id"]: v for v, _, _ in queued}
        ca, corr_new, corr_skipped = process_corrections(run, date, a.dry_run, cap, on_entry=None if a.dry_run else on_corr,
                                                        accepted=accepted)
    except Exception as e:          # a fault in the corrections step never stops the links or the queue, and never loses an undo record
        ca = list(corr_cur)         # what was already written stays in the ledger and gets its changelog row
        corr_err = "%s: %s" % (type(e).__name__, str(e)[:160])
        corr_skipped = [{"id": "-", "reason": "corrections step failed: %s" % type(e).__name__}]
    corr_cur[:] = ca
    # Keep one item per finding even when corrections are in queue-only mode.
    fixed = {str(e["id"]) for e in ca}
    fixed.update(str(e["id"]) for e in corr_skipped if e.get("queued"))
    queued = [(v, j, why) for v, j, why in queued if v["id"] not in fixed]
    ctxt = ("; corrections: %s %d, queued %d, skipped %d" % ("would apply" if a.dry_run else "applied", len(ca), len(corr_new), len(corr_skipped))
            if (ca or corr_new or corr_skipped) else "")
    if corr_err:
        print("ERROR: the corrections step failed (%s); %d already applied stay in the ledger and can be reverted" % (corr_err, len(ca)),
              file=sys.stderr)
    if a.dry_run:
        print("DRY RUN: would apply %d links, queue %d, skip %d, rejected %d%s%s" %
              (len(applied), len(queued), len(skipped), len(rejected), " (queue-only mode)" if queue_only else "", ctxt))
        return 1 if corr_err else 0
    C.jdump(ledger(), ledger_p)
    existing = C.read(C.QUEUE)
    new = []
    for v, j, why in queued:
        key, txt = queue_entry(v, j, date, why)
        if "dq:%s" % key not in existing:
            new.append(txt)
    for key, txt in corr_new:
        if "dq:%s" % key not in existing:
            new.append(txt)
    if new:
        head = "" if existing else ("# Dream cycle QUEUE\n\nNeeds your decision. Every item has verbatim quotes and a proposed action. "
                                    "Nothing here was applied. Tick `[x]` when handled; nothing reads this file to edit the wiki.\n")
        os.makedirs(os.path.dirname(C.QUEUE), exist_ok=True)
        with open(C.QUEUE, "a", encoding="utf-8") as fh:
            fh.write(head + "\n## %s\n" % date + "\n".join(new) + "\n")
    if applied:
        C.changelog_add("| %s | **Dream cycle: %d links added.** Nightly consolidation added %d `## Related` links (each tagged "
                        "`(dream %s)`; ledger `memory/dream/%s/applied.json`; undo with `python3 scripts/dream/revert.py %s`). "
                        "Links only, no prose edits. First: `%s` -> `%s`. |" %
                        (date, len(applied), len(applied), date, date, date, applied[0]["from"], applied[0]["to"]))
    if ca:
        C.changelog_add("| %s | **Dream cycle: %d corrections applied.** Each keeps the old text and adds the fix beside it (ledger "
                        "`memory/dream/%s/applied.json`; undo with `python3 scripts/dream/revert.py %s`). First: `%s`. |" %
                        (date, len(ca), date, date, ca[0]["file"]))
    print("dream apply %s: applied %d, queued %d, skipped %d, rejected %d, held %d%s%s" %
          (date, len(applied), len(new), len(skipped), len(rejected), len(held), " (queue-only mode)" if queue_only else "", ctxt))
    return 1 if corr_err else 0


if __name__ == "__main__":
    sys.exit(main())
