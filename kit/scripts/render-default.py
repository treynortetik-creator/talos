#!/usr/bin/env python3
"""render-default.py -- render a working default agent into a folder, with no setup interview.

    python3 scripts/render-default.py --into <agent folder>

Writes CLAUDE.md (from templates/CLAUDE.md.tmpl), the five memory files, a stub wiki/me.md and wiki/_onboarding-progress.md
(state not_offered). A neutral persona is filled in; a CLAUDE.md line the interview would have to answer
(the owner, how they like answers) is left out. It refuses, writing nothing and exiting non-zero, unless
CLAUDE.md is missing or is byte-identical to a shipped placeholder (kit/CLAUDE.md, today's or an earlier one): a tuned CLAUDE.md is never touched.
Other existing files are never overwritten. Running the interview later replaces these with real answers."""
import argparse
import hashlib, datetime, pathlib, re, sys

VALUES = {
    "FAMILIAR_NAME": "Talos",
    "FAMILIAR_PERSONA": "A direct, capable assistant that remembers what the owner tells it.",
    "FAMILIAR_TONE": "Plain, brief, no filler.",
    "DATE": datetime.date.today().isoformat(),
}
PLACEHOLDER_MARKER = "<!-- talos:placeholder -->"
# sha256 of the shipped kit/CLAUDE.md. Pinned here because in an installed agent this script sits beside the live
# CLAUDE.md, so "the shipped file" is not on disk to compare with. scripts/kit-default-agent.test.ts keeps it in step.
PLACEHOLDER_SHA256 = "7d380cb6a4d6a00d1d48b5804038156677c05268b55ca0da83e77f7812204724"
# The placeholder of the releases before this one, for an install that stopped before the render. One line: the root
# install.sh (scripts/install-first-commit.sh, old_placeholder) looks the sum up here.
OLD_PLACEHOLDER_SHA256 = ("aaffb8f84d57549527f1753b5efe4aa747ce842637f0f076e469931415861439",)
ME_STUB = """---
title: Me
type: person
created: {d}
updated: {d}
status: stub
description: Who the owner of this agent is; a stub until it is filled in.
---
# Me

The owner of this agent. Not yet captured: role, goals, timezone. Fill this in as it comes up, or run the setup interview
(see [[README]] and [[_index]]).
"""
INDEX_SHIPPED = "*(the agent creates these during setup — this list is empty on purpose)*"
INDEX_ME = "- [[me]] — the owner of this agent (stub until captured)"
PROGRESS_STATE = "**Interview state:** not_offered. The agent already works; the interview is optional and can be started any time.\n\n"


def render(text: str) -> str:
    return re.sub(r"\{\{([A-Z_]+)\}\}", lambda m: VALUES.get(m.group(1), "TBD"), text)


def drop_unanswered(text: str) -> str:
    """CLAUDE.md without the lines nobody has answered, and without the headings left with nothing under them."""
    kept = [ln for ln in text.splitlines() if all(t in VALUES for t in re.findall(r"\{\{([A-Z_]+)\}\}", ln))]
    out = re.sub(r"^## [^\n]*\n(?=\n*(?:## |\Z))", "", "\n".join(kept) + "\n", flags=re.M)
    return re.sub(r"\n{3,}", "\n\n", out).rstrip() + "\n"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--into", required=True)
    dst = pathlib.Path(ap.parse_args().into)
    kit = pathlib.Path(__file__).resolve().parent.parent
    cfg = dst / "CLAUDE.md"
    # The one overwrite this script ever does is replacing the shipped placeholder, byte for byte. A file that only
    # contains the marker (the owner quoted it, or wrote under the placeholder) is somebody's config.
    if cfg.exists() and hashlib.sha256(cfg.read_bytes()).hexdigest() not in (PLACEHOLDER_SHA256, *OLD_PLACEHOLDER_SHA256):
        print(f"refusing: {cfg} exists and is not the shipped placeholder, so it may be tuned. Nothing was changed.", file=sys.stderr)
        return 2
    plan = {"CLAUDE.md": "templates/CLAUDE.md.tmpl"}
    for n in ("STATE", "tasks", "decisions-ledger", "HANDOFF", "rules-ledger"):
        plan[f"memory/{n}.md"] = f"templates/{n}.md.tmpl"
    for out, src in plan.items():
        target = dst / out
        if target.exists() and out != "CLAUDE.md":
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        text = (kit / src).read_text()
        target.write_text(render(drop_unanswered(text) if out == "CLAUDE.md" else text))
    me = dst / "wiki" / "me.md"
    if not me.exists():
        me.parent.mkdir(parents=True, exist_ok=True)
        me.write_text(ME_STUB.format(d=VALUES["DATE"]))
    prog = dst / "wiki" / "_onboarding-progress.md"
    if not prog.exists():
        text = (kit / "templates/_onboarding-progress.md.tmpl").read_text()
        head, sep, rest = text.partition("\n\n")
        prog.write_text(head + sep + PROGRESS_STATE + rest)
    # Link the stub from the shipped, still-empty index. An index the owner has already written is left alone.
    idx = dst / "wiki" / "_index.md"
    if idx.exists():
        t = idx.read_text()
        if INDEX_SHIPPED in t and "[[me]]" not in t:
            idx.write_text(t.replace(INDEX_SHIPPED, INDEX_ME, 1))
    print(f"rendered the default agent into {dst}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
