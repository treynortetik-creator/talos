#!/usr/bin/env python3
"""dream/collect.py: step 1 of the nightly dream cycle. NO LLM.

Gathers wiki notes (wiki/**/*.md) and daily logs (memory/YYYY-MM-DD.md) changed in the last N days (git when the
agent folder is its own git repo, file modification times otherwise). HARD EXCLUDES any path with a 'personal'
component and any .env file. Daily-log lines pass a personal-name filter built from an OPTIONAL private vault
(file NAMES under <vault>/people/ and the lines of <vault>/_guard-terms.txt; vault note contents are never read).
No vault configured means an empty filter.

Caps at --max-notes (default 12: one session does all the reading), ranked by recency x link-poverty, in shards
of at most 4 notes. Adds no-LLM hints: Adamic-Adar missing-link candidates, wiki-lint hits for the changed notes,
and neighbour excerpts from ONE `scripts/recall.py --batch` call (lexical-only is fine; the degradation is
recorded in collect.json "errors").

Output: memory/dream/<date>/collect.json and shards/shard-NN.json. Works with no arguments (last day, today).

  python3 scripts/dream/collect.py
  python3 scripts/dream/collect.py --days 7 --max-notes 20 --no-recall
"""
import argparse
import datetime
import hashlib
import importlib.util
import json
import math
import os
import re
import subprocess
import sys
import time
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402
import stale_check  # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
try:
    import _talos_git as _tg  # noqa: E402  (a real git or none: never Apple's install-dialog stub)
except ImportError:           # a lone copy of this file without its neighbours: the same rule, inline
    import shutil as _sh
    import types as _types

    def _real_git(env=None):
        env = os.environ if env is None else env
        g = _sh.which("git", path=env.get("PATH"))
        if not g:
            return None
        stub = env.get("TALOS_TEST_SHIM_GIT") or env.get("TALOS_TEST_SHIM_PYTHON")
        stubs = [env.get("TALOS_TEST_SHIM_GIT") or "/usr/bin/git", env.get("TALOS_TEST_SHIM_PYTHON") or "/usr/bin/python3"]
        if any(g == s or (os.path.exists(g) and os.path.exists(s) and os.path.samefile(g, s)) for s in stubs) and (sys.platform == "darwin" or stub):
            xs = _sh.which("xcode-select", path=env.get("PATH"))   # no xcode-select to ask counts as no tools
            try:
                if xs is None or subprocess.run([xs, "-p"], capture_output=True, timeout=10).returncode != 0:
                    return None
            except Exception:
                return None
        return g

    def _git_dir_above(path):
        d = os.path.abspath(path)
        while not os.path.lexists(os.path.join(d, ".git")):
            if os.path.dirname(d) == d:
                return None
            d = os.path.dirname(d)
        return d

    _tg = _types.SimpleNamespace(real_git=_real_git, git_dir_above=_git_dir_above, source_commit=lambda src: "")

NOTE_CHARS = {"wiki": 6000, "daily-log": 5000}
EXCERPT_CHARS = 420
MAX_SHARD = 4
LINK_RE = re.compile(r"\[\[([^\]]+)\]\]")
STALE_OUTPUTS = ("verified.json", "dropped.json", "verify-summary.json", "judged.json", "run.json", "digest.txt",
                 "corrections.json", "corrections-verified.json", "corrections-dropped.json", "corrections-verify-summary.json")


def _git_bin():
    """A real git, and only in a folder that has its own .git: never Apple's install-dialog stub, never a tarball with no .git."""
    return _tg.real_git() if os.path.lexists(os.path.join(C.ROOT, ".git")) else None


def git(*args, timeout=60):
    g = _git_bin()
    if not g:
        return ""
    try:
        # no optional lock: a git status that crashes on a damaged index, or is stopped at the timeout, leaves index.lock behind
        r = subprocess.run([g, "-C", C.ROOT, "-c", "core.quotepath=off"] + list(args), env=dict(os.environ, GIT_OPTIONAL_LOCKS="0"),
                           capture_output=True, text=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else ""
    except Exception:
        return ""


def git_is_own_repo():
    g = _git_bin()
    if not g:
        return False
    try:
        r = subprocess.run([g, "-C", C.ROOT, "rev-parse", "--show-prefix"], capture_output=True, text=True, timeout=20)
        return r.returncode == 0 and r.stdout.strip() == ""
    except Exception:
        return False


def changed_paths(days):
    """agent-relative path -> epoch of last change, from git (if any) plus modification times."""
    found = {}
    cutoff = time.time() - days * 86400
    if git_is_own_repo():
        ts = 0
        out = git("log", "--since=%s days ago" % days, "--name-only", "--pretty=format:@@%ct", "--",
                  *C.TOPS)
        for ln in out.splitlines():
            if ln.startswith("@@"):
                ts = int(ln[2:] or 0)
            elif ln.strip():
                found[ln.strip()] = max(found.get(ln.strip(), 0), ts)
        for ln in git("status", "--porcelain", "--untracked-files=all", "--", *C.TOPS).splitlines():
            p = ln[3:].strip().strip('"')
            if " -> " in p:
                p = p.split(" -> ")[-1]
            if p:
                found.setdefault(p, 0)
    # mtime scan: also the only source outside git. 'personal' folders are walked for mtimes only so they can be
    # COUNTED and rejected; nothing in them is ever read.
    for top in C.TOPS:
        for dp, dn, fns in os.walk(os.path.join(C.ROOT, top)):
            dn[:] = [d for d in dn if not d.startswith(".") and d not in ("dream", "briefs")]
            for fn in fns:
                full = os.path.join(dp, fn)
                try:
                    m = os.path.getmtime(full)
                except OSError:
                    continue
                if m >= cutoff:
                    r = C.rel(full)
                    found[r] = max(found.get(r, 0), int(m))
    return found


def parse_note(path):
    txt = C.read(path)
    slug = os.path.splitext(os.path.basename(path))[0]
    links = {os.path.basename(l.split("|")[0].split("#")[0].strip()).lower() for l in LINK_RE.findall(txt) if l.strip()}
    return slug.lower(), {"slug": slug, "links": links, "path": C.rel(path), "title": title_desc(txt, path)[0]}


def load_graph():
    """Adamic-Adar inputs: nodes (slug_lower -> {slug, links}) and an undirected adjacency over the wiki."""
    nodes = {}
    for root, dirs, files in os.walk(C.WIKI):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() not in C.SKIP_DIR_PARTS and d.lower() != "personal"]
        for fn in files:
            if fn.endswith(".md") and not fn.startswith("_") and fn.lower() not in C.SKIP_BASENAMES:
                if C.is_private_note(os.path.join(root, fn)):
                    continue            # a confidential or archived note is no node: it is never offered as a link candidate
                s, d = parse_note(os.path.join(root, fn))
                nodes[s] = d
    adj = {s: set() for s in nodes}
    for s, d in nodes.items():
        for lk in d["links"]:
            if lk in nodes and lk != s:
                adj[s].add(lk)
                adj[lk].add(s)
    return nodes, adj


def adamic_adar(nodes, adj):
    """Unlinked pairs that share neighbours, scored by sum of 1/log(degree of the shared neighbour)."""
    score = defaultdict(float)
    for v in nodes:
        nb = sorted(adj[v])
        if len(nb) < 2:
            continue
        w = 1.0 / math.log(max(len(nb), 2))
        for i in range(len(nb)):
            for j in range(i + 1, len(nb)):
                a, b = nb[i], nb[j]
                if b not in adj[a]:
                    score[(a, b)] += w
    return sorted(score.items(), key=lambda x: (-x[1], x[0]))


def ai_pairs(nodes, adj, changed_slugs, per_note=6, total=60):
    cs = {s.lower() for s in changed_slugs}
    out, cnt = [], {}
    for (a, b), sc in adamic_adar(nodes, adj):
        hit = [x for x in (a, b) if x in cs]
        if not hit or all(cnt.get(x, 0) >= per_note for x in hit):
            continue
        for x in hit:
            cnt[x] = cnt.get(x, 0) + 1
        out.append({"a": nodes[a]["slug"], "b": nodes[b]["slug"], "score": round(sc, 2), "shared": len(adj[a] & adj[b])})
        if len(out) >= total:
            break
    return out


def lint_hits(slugs):
    lint = os.path.join(C.ROOT, "scripts", "wiki-lint.py")
    if not os.path.isfile(lint) or not os.path.isdir(C.WIKI):
        return [], ""                          # skip quietly: the linter is optional here
    args = [sys.executable, lint, C.WIKI_REL, "--hide-private"]      # a line about a confidential or archived note is not printed
    if os.path.isdir(C.MEM):
        args += ["--extra-dir", "memory"]
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=120, cwd=C.ROOT)
    except Exception as e:
        return [], "wiki-lint failed: %s" % type(e).__name__
    cs = {s.lower() for s in slugs}
    hits = []
    for ln in (r.stdout or "").splitlines():
        low = ln.lower()
        if any(re.search(r"(?<![a-z0-9-])" + re.escape(s) + r"(?![a-z0-9-])", low) for s in cs):
            hits.append(ln.strip()[:240])
        if len(hits) >= 40:
            break
    return hits, ""


def recall_neighbours(queries, k=8, timeout=300):
    """ONE recall.py --batch process (never parallel). -> ({query: [hits]}, [warnings]). Fail-soft."""
    if not queries:
        return {}, []
    rp = os.path.join(C.ROOT, "scripts", "recall.py")
    if not os.path.isfile(rp):
        return {}, ["recall.py not found: no neighbour excerpts"]
    try:
        r = subprocess.run([sys.executable, rp, "--batch"] + list(queries) + ["-k", str(k)],
                           capture_output=True, text=True, timeout=timeout, cwd=C.ROOT,
                           env=dict(os.environ, TALOS_NO_GAPLOG="1", RECALL_ENTITY="0"))   # not gaps; and no entity arm: the query names the note itself, so its linkers would fill every slot
        d = json.loads(r.stdout)
    except Exception as e:
        return {}, ["recall --batch failed (%s): no neighbour excerpts" % type(e).__name__]
    warns = []
    if d.get("semantic") not in (None, "live"):
        warns.append("recall: semantic search is %s, neighbours are lexical only" % d.get("semantic"))
    return d.get("batch") or {}, warns


def correction_leads(gl, seen, nf, nodes):
    """Hints only. The bridge saves note paths, never the owner's words. Recheck privacy before using them."""
    hints = []

    def add(note, stamp):
        text = "Check for a correction"
        if len(hints) >= 3 or nf.hits(note) or any(h["note"] == note for h in hints):
            return
        key = hashlib.sha256((note + "|" + text + "|" + stamp).encode()).hexdigest()[:12]
        if key not in seen:
            hints.append({"id": key, "kind": "wrong", "note": note, "what": text})
            seen.add(key)

    folder = os.path.join(gl.state_dir(), "reflex-sessions")
    if os.path.isdir(folder) and not os.path.islink(folder):
        for name in os.listdir(folder):
            if not name.startswith("thread-") or not name.endswith(".json.review"):
                continue
            try:
                path = os.path.join(folder, name)
                if os.path.islink(path) or not os.path.isfile(path):
                    continue
                with os.fdopen(gl._open_regular(path, os.O_RDONLY | os.O_NONBLOCK), encoding="utf-8") as fh:
                    row = json.loads(fh.read(4096))
                if not 0 <= time.time() - row["ts"] / 1000 <= 3 * 86400:
                    continue
                for note in row["paths"][:3]:
                    if isinstance(note, str) and gl.clean(note) == note and C.plain_note_path(note) and not C.NPV.is_private_file(os.path.join(C.ROOT, note)):
                        add(note, str(row["ts"]))
            except (ValueError, OSError, TypeError, KeyError):
                continue

    def allowed(path):
        if C.is_personal_path(path) or os.path.islink(path):
            return False
        if os.path.isdir(path):
            return not C.marked_folder(os.path.join(path, "entry"))
        return os.path.isfile(path) and not C.marked_folder(path) and not C.NPV.is_private_file(path)

    # Use the same dated entries as the compaction hook, even on a day with no compaction.
    hook = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(gl.__file__))), "hooks", "compaction-guard.py")
    if os.path.isfile(hook):
        try:
            spec = importlib.util.spec_from_file_location("compaction_guard", hook)
            guard = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(guard)
            if guard.C.ROOT == C.ROOT and not guard.C.killed(guard.KILL_NAME):
                for line in guard.corrections(allowed):
                    if len(hints) >= 3:
                        break
                    if not line.startswith("- ") or nf.hits(line) or re.search(r"(?i)\bpersonal\b", line):
                        continue
                    # Match titles and filenames here. Only a note path goes to recall or into a shard.
                    words = " " + " ".join(re.findall(r"[^\W_]+", line.casefold())) + " "
                    for node in nodes.values():
                        names = (" ".join(re.findall(r"[^\W_]+", n.casefold())) for n in (node["slug"], node["title"]))
                        if any(len(n) >= 3 and " " + n + " " in words for n in names):
                            note = node["path"]
                            if gl.clean(note) == note and C.plain_note_path(note):
                                add(note, line)
                            if len(hints) >= 3:
                                break
        except (Exception, SystemExit):
            pass
    return hints


def gap_leads(run_root, date, nf, nodes, days=14):
    """Leads from scripts/gap_log.py: weak searches and notes an agent flagged as wrong or missing. A lead already handed to an
    earlier run (its id is in that run's gaps.json) is skipped. A lead says WHERE to look and is NEVER evidence: nothing in it
    may be quoted or written into a note. Only a run that FINISHED counts as having been handed its leads: its folder holds
    verify-summary.json, which verify_quotes.py writes after the model session has proposed. A run that failed before that
    leaves its leads for the next night. With the gap-log kill switch set, nothing is handed. -> (flags, searches, error string)"""
    try:
        spec = importlib.util.spec_from_file_location("gap_log", os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "gap_log.py"))
        gl = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gl)
        if gl.off():
            return [], [], ""
        seen = set()
        for d in (os.listdir(run_root) if os.path.isdir(run_root) else []):
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d) and d != date and os.path.isfile(os.path.join(run_root, d, "verify-summary.json")):
                seen.update((C.jload(os.path.join(run_root, d, "gaps.json"), {}) or {}).get("handed", []))
        fl, se = gl.leads(days, seen, lambda t: bool(nf.hits(t)))
        # a lead that points at a confidential or archived note (the note a flag is about, the top hit of a weak search) is not handed on
        fl = [f for f in fl if not (f.get("note") and C.is_private_note(f["note"]))]
        se = [g for g in se if not (g.get("top") and C.is_private_note(g["top"]))]
        fl = correction_leads(gl, seen, nf, nodes) + fl
        return fl, se, ""
    except Exception as e:
        return [], [], "gap_leads: %s: %s" % (type(e).__name__, str(e)[:120])


def neighbour_ok(relpath):
    """May this recall hit be offered as a neighbour excerpt? A wiki note the cycle may read: allowed_input leaves out personal/ notes,
    `_` files and, above all, a confidential or archived note (recall.py answers a direct question and finds those on purpose;
    the nightly cycle does not carry them into a shard unasked)."""
    r = relpath.replace(os.sep, "/")
    return (r.startswith(C.WIKI_REL + "/") and C.allowed_input(r) and not C.is_personal_path(os.path.join(C.ROOT, r)))


def title_desc(text, path):
    t = d = ""
    fm = C.front_of(text)
    if fm:
        tm = re.search(r"(?m)^title:\s*(.+?)\s*$", fm)
        dm = re.search(r"(?m)^description:\s*(.+?)\s*$", fm)
        t = tm.group(1).strip("\"' ") if tm else ""
        d = dm.group(1).strip("\"' ") if dm else ""
    if not t:
        hm = re.search(r"(?m)^#\s+(.+?)\s*$", text)
        t = hm.group(1) if hm else os.path.basename(path)[:-3].replace("-", " ")
    return t, d


def main(argv=None):
    ap = argparse.ArgumentParser(description="Gather what changed and cut it into shards. No LLM.")
    ap.add_argument("--days", type=float, default=1)
    ap.add_argument("--date", default=None, help="run folder name (default: today, local date)")
    ap.add_argument("--max-notes", type=int, default=12)
    ap.add_argument("--shard-size", type=int, default=MAX_SHARD)
    ap.add_argument("--no-recall", action="store_true")
    ap.add_argument("--force", action="store_true", help="re-collect even if a ledger says the night was applied")
    a = ap.parse_args(argv)
    date = a.date or C.today()
    run = C.run_dir(date)
    if C.NPV is None or C.NPV.rule_missing():          # nothing could be judged, so nothing would be read: say so instead of a quiet empty night
        print("talos: note-privacy rule missing (hooks/_talos_noteprivacy.py); private-note filtering failed closed; reinstall the kit", file=sys.stderr)
        return 3
    if os.path.exists(os.path.join(run, "applied.json")) and not a.force:
        if os.environ.get("CHRONOS_DREAM_PREFLIGHT") == "1":        # this night is done: nothing new to review, and nothing failed
            print("COLLECTED %s notes=0 shards=0" % date)
            return 0
        print("dream collect %s: this night was already applied (applied.json exists); revert it or pass --force" % date)
        return 1

    nf = C.NameFilter()
    raw = changed_paths(a.days)
    excluded_personal = sum(1 for p in raw if C.is_personal_path(os.path.join(C.ROOT, p)))
    excluded_private = sum(1 for p in raw if p.startswith(C.WIKI_REL + "/") and p.endswith(".md") and not C.is_personal_path(os.path.join(C.ROOT, p))
                           and os.path.isfile(os.path.join(C.ROOT, p)) and C.is_private_note(p))      # a count only: never a name
    keep = {p: ts for p, ts in raw.items() if C.allowed_input(p) and os.path.isfile(os.path.join(C.ROOT, p))}
    nodes, adj = load_graph()
    now = time.time()
    scored = []
    for p, ts in keep.items():
        full = os.path.join(C.ROOT, p)
        mt = max(ts, int(os.path.getmtime(full)))
        age = max((now - mt) / 86400.0, 0.0)
        slug = os.path.basename(p)[:-3].lower()
        deg = len(adj.get(slug, ()))
        scored.append(((1.0 / (1 + age)) * (1.0 / (1 + deg)) + 1e-9, p, mt, deg))
    scored.sort(key=lambda x: (-x[0], x[1]))
    chosen, rolled = scored[:max(a.max_notes, 0)], scored[max(a.max_notes, 0):]

    notes, dropped_lines = [], 0
    for sc, p, mt, deg in chosen:
        text = C.read(os.path.join(C.ROOT, p))
        k = C.kind_of(p)
        if k == "daily-log":
            text, nd = nf.filter_text(text)
            dropped_lines += nd
        t, d = title_desc(text, p)
        if k == "daily-log":
            t = os.path.basename(p)[:-3] + " daily log"
        notes.append({"path": p, "slug": os.path.basename(p)[:-3], "kind": k, "title": t, "description": d,
                      "mtime": datetime.datetime.fromtimestamp(mt).isoformat(timespec="minutes"),
                      "degree": deg, "score": round(sc, 5),
                      "text": text[:NOTE_CHARS[k]], "truncated": len(text) > NOTE_CHARS[k]})

    errors = []
    pairs = ai_pairs(nodes, adj, [n["slug"] for n in notes if n["kind"] == "wiki"])
    lint, err = lint_hits([n["slug"] for n in notes])
    if err:
        errors.append(err)

    gap_flags, gap_searches, gap_err = gap_leads(C.DREAM, date, nf, nodes)
    if gap_err:
        errors.append(gap_err)

    # Use the existing batch. Even on a quiet night a lead can point to a pair of older notes.
    queries = [f.get("note") or f.get("what") for f in gap_flags[:3]] + [g["query"] for g in gap_searches[:3]]
    queries = [q.replace("/", " ").replace("-", " ")[:160].strip() for q in queries if q][:6]
    nb, neighbours = {}, []
    if not a.no_recall and (notes or queries):
        qmap = {n["path"]: (n["title"] + " " + n["description"])[:200].strip() for n in notes}
        res, warns = recall_neighbours(sorted(set(q for q in list(qmap.values()) + queries if q)))
        errors += warns
        for q in queries:
            for hit in res.get(q, []):
                path = hit.get("file", "")
                if len(neighbours) >= 4 or hit.get("file_altered") or not C.plain_note_path(path):
                    continue
                excerpt = " ".join((hit.get("chunk") or hit.get("snippet") or "").split()[:50])[:EXCERPT_CHARS]
                if excerpt and not nf.hits(path + " " + excerpt) and C.norm(excerpt) in C.norm(C.readable_text(path) or ""):
                    item = {"path": path, "excerpt": excerpt}
                    if item not in neighbours:
                        neighbours.append(item)
        for pth, q in qmap.items():
            lst = []
            for h in res.get(q, []):
                f = h.get("file", "")
                if h.get("file_altered") or f == pth or not neighbour_ok(f):     # an altered (cleaned) name may be another note's
                    continue
                ex = " ".join((h.get("chunk") or h.get("snippet") or "").split())[:EXCERPT_CHARS]
                if ex:
                    lst.append({"path": f, "slug": os.path.basename(f)[:-3], "heading": h.get("heading", ""),
                                "line": h.get("line"), "excerpt": ex})
                if len(lst) >= 4:
                    break
            nb[pth] = lst
    elif a.no_recall:
        errors.append("recall skipped (--no-recall)")

    try:                          # notes past their own stale_after, listed before any model sees anything (no model here)
        stale = stale_check.stale_notes(limit=0)
        stale_total = len(stale)
        stale = stale[:40]
    except Exception as e:
        stale, stale_total = [], 0
        errors.append("stale_check: %s: %s" % (type(e).__name__, str(e)[:120]))

    sdir = os.path.join(run, "shards")
    os.makedirs(sdir, exist_ok=True)
    for old in os.listdir(sdir):
        if old.startswith("shard-"):
            os.remove(os.path.join(sdir, old))
    d = os.path.join(run, "proposals")
    if os.path.isdir(d):
        for old in os.listdir(d):
            if old.endswith(".json"):
                os.remove(os.path.join(d, old))
    for fn in STALE_OUTPUTS:
        if os.path.isfile(os.path.join(run, fn)):
            os.remove(os.path.join(run, fn))
    os.makedirs(os.path.join(run, "proposals"), exist_ok=True)
    size = max(1, min(a.shard_size, MAX_SHARD))
    shards = 0
    for i in range(0, len(notes) or (1 if gap_flags or gap_searches else 0), size):
        grp = notes[i:i + size]
        slugs = {n["slug"].lower() for n in grp}
        sh = {"date": date, "shard": shards + 1,
              "instructions": "The text and excerpt fields are your only evidence. Quote them verbatim.",
              "notes": [dict(n, neighbours=nb.get(n["path"], [])) for n in grp],
              "candidate_links": [p for p in pairs if p["a"].lower() in slugs or p["b"].lower() in slugs][:15],
              "lint_hits": [l for l in lint if any(s in l.lower() for s in slugs)][:10]}
        if shards == 0 and (gap_flags or gap_searches):          # the leads go to the run once, in the first shard
            sh["gap_neighbours"] = neighbours
            sh["gap_leads"] = {"instructions": "Leads say where to look, never what is true: they are NEVER evidence. Quote only notes.",
                               "flags": gap_flags, "searches": [{k: v for k, v in g.items() if k != "ids"} for g in gap_searches]}
        if shards == 0 and stale:
            sh["stale_notes"] = {"instructions": "Notes past their own stale_after date, with the verified date when they have one. A lead for what "
                                 "to re-check: never evidence, and never a reason to propose a change without a quote from a note's text.",
                                 "notes": [{k: r[k] for k in ("path", "slug", "stale_after", "days_over", "verified")} for r in stale]}
        shards += 1
        C.jdump(sh, os.path.join(sdir, "shard-%02d.json" % shards))

    coll = {"date": date, "days": a.days, "generated": datetime.datetime.now().isoformat(timespec="seconds"),
            "note_count": len(notes), "shard_count": shards, "max_notes": a.max_notes,
            "personal_paths_excluded": excluded_personal, "private_notes_excluded": excluded_private, "daily_log_lines_dropped": dropped_lines,
            "name_filter_terms": len(nf.terms), "vault_configured": bool(C.vault_dir()),
            "notes": [{k: v for k, v in n.items() if k != "text"} for n in notes],
            "rolled_over": [p for (_, p, _, _) in rolled],
            "candidate_links": pairs, "lint_hits": lint, "errors": errors,
            "stale_count": stale_total, "stale_notes": stale}
    handed = ([f["id"] for f in gap_flags] + [i for g in gap_searches for i in g["ids"]]) if shards else []
    if not shards:
        gap_flags, gap_searches = [], []
    coll["gap_flags"], coll["gap_searches"] = len(gap_flags), len(gap_searches)
    C.jdump({"date": date, "handed": handed, "searches": [{"id": g["id"], "query": g["query"]} for g in gap_searches]},
            os.path.join(run, "gaps.json"))   # the next run skips these ids; digest.py checks the judge's verdict on each search
    C.jdump(coll, os.path.join(run, "collect.json"))
    if os.environ.get("CHRONOS_DREAM_PREFLIGHT") == "1":
        for e in errors:
            print("  note:", e, file=sys.stderr)
        print("COLLECTED %s notes=%d shards=%d" % (date, len(notes), shards))
        return 0
    print("dream collect %s: %d notes (%d rolled over), %d shards, %d link candidates, %d lint hits, "
          "%d personal paths and %d confidential or archived notes excluded, %d daily-log lines dropped, %d gap flags, %d weak-search leads, %d notes past their stale_after" %
          (date, len(notes), len(rolled), shards, len(pairs), len(lint), excluded_personal, excluded_private, dropped_lines,
           len(gap_flags), len(gap_searches), stale_total))
    for e in errors:
        print("  note:", e)
    print("run dir:", run)
    return 0


if __name__ == "__main__":
    sys.exit(main())
