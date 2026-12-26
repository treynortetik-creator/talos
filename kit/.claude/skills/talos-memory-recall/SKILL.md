---
name: talos-memory-recall
description: How and when to search this agent's memory. Use before answering any question about a person, project, decision or past event, and before telling the user "nothing is recorded". Covers recall.py (fuzzy, hybrid) versus wiki-search.sh (exact), reading the status line, and the rule against running recall from several sub-agents at once.
---

# Searching memory

Two tools, one decision: **do you know the exact word, or only the idea?**

| You have | Use | Why |
|---|---|---|
| a name, an ID, a quoted phrase, a file name | `scripts/wiki-search.sh "<term>"` | exact; tries case, kebab/space and plural variants; says whether the search ran |
| a question, a topic, "what did we decide about..." | `python3 scripts/recall.py "<question>"` | fuzzy; lexical search plus (if installed) semantic search, fused and ranked |
| several questions at once | `python3 scripts/recall.py --batch "q1" "q2" "q3"` | one process, JSON out |
| a connected neighbourhood | `python3 scripts/recall.py "<q>" --expand`, then open the `[[links]]` 2-3 deep | answers usually live across linked notes |

## Read the first line of the output

`recall.py` always tells you what ran: `(semantic: live)`, or `NOT INSTALLED`, `NO INDEX`, `INDEX STALE`,
`UNAVAILABLE`. Anything but `live` means the answer is keyword-only: a note that says the same thing in other
words will be missed. Say so if it matters. A new agent has semantic search; an older one gets it with `bash scripts/memory/setup.sh`.

## Read the date and the confidence

Each hit prints `date: <day> (<basis>) | origin: <where>`, and the output starts with `today:`. The date is the day the note is
about (a daily-log name, a dated name, frontmatter, file time last): use it to tell a current answer from an old one, and say
so when the best hit is more than 90 days old. A line that says `likely NOT recorded` means the top note holds under 70% of your
words and scored weakly on meaning search: try other phrasings, then say it may not be recorded; do not answer from the nearest note.

## A zero is a claim about the query

If nothing comes back, the output ends with a verdict. Believe it:

- `SEARCH DEGRADED` means the search path itself failed a control query. This is **not** evidence that
  nothing is recorded. Say the search is degraded and name the cause printed under it.
- `INDEX STALE` means recent notes are not searchable semantically yet. Refresh it (command printed), or
  fall back to `wiki-search.sh`, which reads the files directly.
- `NO RESULTS -- search verified working` means the control term was found, so the search works and nothing
  matched this phrasing. Try two or three other phrasings, then check `wiki/_index.md`, before telling the user
  it is not recorded.
- `NO USABLE WORD` means the query held only one-letter or common words, so there was nothing to look up. This
  is **not** evidence that nothing is recorded. Search again with a name or a more specific word.

## Hard rule: never fan recall out in parallel

Do not let several sub-agents each run `recall.py`. Each run can load the embedding model (hundreds of MB) and
opens the same SQLite index; a handful at once costs memory and lock contention for nothing. Instead:

1. In the main session, run `python3 scripts/recall.py --batch "q1" "q2" ...` once, with every question the
   sub-agents will need.
2. Paste the relevant results into each sub-agent's brief.
3. Sub-agents work from the paste. They do not search.

Searches that do start together take turns on `.index/recall.lock` (up to 20 s, then they run anyway with a note on
stderr), so a stray parallel run is slow, not broken; batching is still the cheaper way.

The index has exactly one writer (`scripts/memory/mem_index.py`, one at a time, guarded by a lock). Readers wait
briefly on a lock instead of failing.

## What is and is not indexed

`wiki/`, `memory/` and `.learnings/`, minus the shipped `wiki/examples/`, the changelog, the graduation log,
the agent log and `memory/briefs/`. Anything under a `personal/` folder is **never** indexed. A note you just
wrote is in the lexical results immediately; it enters the semantic index at the next refresh (session
start, the `talos-memory-index` job, the morning brief or the weekly wiki check).

## After finding something

Cite the notes you used. End by naming what is thin, stale or not seen. If answering produced an insight no note
holds, file it back before moving on.
