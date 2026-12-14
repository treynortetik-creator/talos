"""When recall reranks a query by itself: a pure decision, no I/O. Split out of recall.py (which imports and re-exports these).
Python 3.9: no `X | Y` annotations."""
import os


QUESTION_WORDS = frozenset("who what when where why how which did do does is are was were can should".split())
DECISION_WORDS = frozenset(("decide", "decided", "decision"))


def is_question_shaped(query):
    """True when the query ends with '?', starts with a question word, or has decide/decided/decision as a word. Dumb on
    purpose, so it is easy to predict: a name, a ticket key or a two-word topic stays False."""
    q = (query or "").strip()
    if q.endswith("?"):
        return True
    toks = [t.strip("\"'`()[]{}<>,.;:!?") for t in q.lower().split()]
    toks = [t for t in toks if t]
    return bool(toks) and (toks[0] in QUESTION_WORDS or any(t in DECISION_WORDS for t in toks))


def rerank_force(argv, environ=None):
    """(on, source) when the caller forced it, else None. --no-rerank beats --rerank; flags beat the environment.
    TALOS_RECALL_RERANK is the variable; RECALL_RERANK (the older name) still works when it is not set."""
    environ = os.environ if environ is None else environ
    if "--no-rerank" in argv:
        return (False, "--no-rerank")
    if "--rerank" in argv:
        return (True, "--rerank")
    for var in ("TALOS_RECALL_RERANK", "RECALL_RERANK"):
        v = str(environ.get(var, "")).strip().lower()
        if v in ("1", "true", "yes", "on"):
            return (True, "%s=1" % var)
        if v in ("0", "false", "no", "off"):
            return (False, "%s=0" % var)
    return None


def rerank_decision(query, force, sem_state, gate):
    """-> {"on", "mode": forced|auto, "why", "off_note"}. off_note is the reason to tell the owner (auto mode only)."""
    if force is not None:
        return {"on": force[0], "mode": "forced", "why": "forced %s by %s" % ("on" if force[0] else "off", force[1]), "off_note": None}
    if not is_question_shaped(query):
        return {"on": False, "mode": "auto", "why": "auto: not a question", "off_note": None}
    if not gate[0]:
        return {"on": False, "mode": "auto", "why": "auto: off (%s)" % gate[1], "off_note": gate[1]}
    if sem_state not in ("live", "stale"):
        return {"on": False, "mode": "auto", "why": "auto: needs the semantic search stack", "off_note": None}
    return {"on": True, "mode": "auto", "why": "auto: a question, and a cold rerank took %s here" % gate[1].replace("measured ", ""), "off_note": None}
