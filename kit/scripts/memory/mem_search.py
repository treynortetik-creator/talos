#!/usr/bin/env python3
"""mem_search.py: semantic (nearest-neighbour) search over the agent's sqlite-vec index. Prints JSON.

Run it with the memory venv's python. Normally recall.py calls it for you.

    mem_search.py "query" [--top-k N]            one query
    echo '["q1","q2"]' | mem_search.py --stdin-queries [--top-k N]   many queries, ONE process (the model loads once)

Output: {"model": ..., "results": [{"path","heading","score","distance","snippet"}]}  (paths relative to the agent
folder), or {"model": ..., "batch": {query: [results]}}. Read-only on the index.

The index is as old as its last run. A hit whose note is gone or no longer searchable is left out; when the note no longer holds the
stored text, "heading" and "snippet" are empty (the old text is never printed). recall.py leaves such a hit out.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import corpus  # noqa: E402
import mem_common as M  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("query", nargs="*")
ap.add_argument("--top-k", type=int, default=10)
ap.add_argument("--stdin-queries", action="store_true")
ap.add_argument("--json", action="store_true")      # accepted for symmetry; output is always JSON
A = ap.parse_args()


_NOTES = {}      # path as indexed -> the note's text now; only notes that may be searched now (filled once per process)


def note_now(path):
    """The text of an indexed note as it is now, or "" when it is gone, blank, unreadable or no longer searchable."""
    if not _NOTES:
        _NOTES.update((os.path.relpath(f, corpus.ROOT).replace(os.sep, "/"), None) for f in corpus.source_files())
    if path not in _NOTES:
        return ""
    if _NOTES[path] is None:
        try:
            with open(os.path.join(corpus.ROOT, path), encoding="utf-8", errors="replace") as fh:
                _NOTES[path] = fh.read()
        except OSError:
            _NOTES[path] = ""
    return _NOTES[path]


def search(db, hf_name, query, topk):
    qv = M.embed_query(hf_name, query)
    # KNN has to live alone in a subquery (a sqlite-vec requirement); then join back to the chunk text.
    rows = list(db.execute(
        "SELECT c.path, c.heading, c.text, k.distance FROM "
        "  (SELECT rowid, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?) k "
        "  JOIN chunks c ON c.id = k.rowid ORDER BY k.distance",
        (M.serialize(qv), topk)))
    out = []
    for path, heading, text, dist in rows:
        now = note_now(path)
        if not now.strip():
            continue
        if not corpus.chunk_is_current(now, heading, text):
            heading, text = "", ""
        text = corpus.without_updated(heading, text)
        d = float(dist)
        out.append({"path": path, "heading": heading or "",
                    "score": round(max(0.0, 1.0 - (d * d) / 2.0), 4),     # cosine similarity from L2 of unit vectors
                    "distance": round(d, 4), "snippet": text[:corpus.SNIPPET_CHARS]})
    return out


def main():
    if not os.path.exists(M.DB_PATH):
        print(json.dumps({"error": "no index", "results": []}))
        return 0
    db = M.connect()
    hf_name = M.get_meta(db, "model")
    if not hf_name:
        print(json.dumps({"error": "index has no model recorded; re-run mem_index.py --full", "results": []}))
        return 0
    if A.stdin_queries:
        queries = json.loads(sys.stdin.read() or "[]")
        print(json.dumps({"model": hf_name, "batch": {q: search(db, hf_name, q, A.top_k) for q in queries}}))
    else:
        query = " ".join(A.query).strip()
        if not query:
            print('usage: mem_search.py "query" [--top-k N]', file=sys.stderr)
            return 2
        print(json.dumps({"model": hf_name, "query": query, "results": search(db, hf_name, query, A.top_k)}))
    db.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
