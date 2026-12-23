# The dream cycle (opt-in nightly memory consolidation)

Once a night, one headless session reads what changed in your wiki and daily logs and looks for four things:
notes that should link to each other, two notes that disagree, an old fact a newer note has overtaken, and a dated
fact written as if it were timeless. **It connects and flags. It never rewrites, unless you switch corrections on (see below).**

Job: `talos-dream-cycle` (ships disabled, restricted, 02:30 daily). Scripts: `scripts/dream/`. Tests: `bash scripts/test-dream.sh`.

## What it will and will not touch

| | |
|---|---|
| Reads | `wiki/**/*.md` notes and `memory/YYYY-MM-DD.md` daily logs that changed in the last day |
| Never reads | any path with a `personal` folder in it, `.env` files, `wiki/examples/`, `_*.md` bookkeeping files, README/CLAUDE/index |
| Writes to the wiki | only `- [[target]] - reason (dream YYYY-MM-DD)` bullets in the `## Related` section of an existing note (a `## Related` section is added if the note has none), above any `<!-- TIMELINE:APPEND-ONLY -->` separator, at most 15 a night, plus one row in `wiki/_changelog.md` |
| Writes elsewhere | `memory/dream/` only: the run folders, `QUEUE.md`, and the ledger |
| Sends | nothing. No message, mail or post. `notify` is `failure`, so you hear about it only when a run fails |

Everything the model finds that is not a link (contradiction, supersession, flattened date, stale fact) goes into
`memory/dream/QUEUE.md` as an unchecked item with the two verbatim quotes, `file:line`, and a proposed action.
Nothing reads that file to edit anything. It is a to-do list for you.

Three checks run with no model. **Stale notes:** `collect.py` lists every note past its own `stale_after:` date (with its
`verified:` date when it has one) in shard 01, using the same rule as the weekly lint (`scripts/dream/stale_check.py`).
**Search verdicts:** for each weak search handed to the night run the judge says "exists", "missing" or "unclear"; "exists"
counts only if its quote is really in the note it names, otherwise the digest calls it unclear. **Queue recheck:** before it
queues anything, `apply.py` looks again at the open items in `QUEUE.md` (`scripts/dream/recheck_queue.py`). An item whose
quote or target note is gone is cleared as already fixed (so is an item that carries an `old:` line, written by hand, once that text is gone from the note; the night run does not write one), one whose note is now `superseded` or `archived` is
rejected, and a repeat of an earlier item is dropped. Cleared items are logged in `memory/dream/QUEUE-cleared-<date>.md` and
their keys stay, so they are not queued again. A new item is held, not queued, when its note is gone, is now `superseded` or `archived`, or no longer holds the quote; the digest says how many and why. The recheck keeps a lock file beside `QUEUE.md` while it runs and re-reads the queue just before it rewrites it: if you edited it meanwhile, nothing is rewritten that night and the same items are looked at again the next.
The stale list skips `wiki/_archive` and personal notes, and when two notes share a name it lists both (the weekly lint does not).
These checks only drop or hold items; none of them writes a note.

## Turn it on

```bash
python3 scripts/talos-jobs.py enable talos-dream-cycle            # 02:30 daily; add --time 03:10 to move it
python3 scripts/talos-jobs.py disable talos-dream-cycle           # off again
```

Try it by hand first, no model involved, to see what it would hand the session:

```bash
python3 scripts/dream/collect.py --days 7 --no-recall    # writes memory/dream/<today>/shards/, prints counts
```

Start in **queue-only mode** if you want to review before anything touches the wiki: `touch memory/dream/QUEUE-ONLY`.
Links are then queued like everything else and nothing is applied. Delete the file to let links through.

## Corrections (off by default)

A **correction** is one exact replacement inside one wiki note: the night run finds a sentence that newer evidence has
overtaken and proposes the fixed sentence. A correction **keeps history**: the old sentence stays word for word inside the
new text (with the fix and its date beside it), no date, number, link or URL is lost, and any new date or number has to appear
in the evidence quote. It never touches frontmatter or a timeline section, and never a note that is frozen, private, a link
to somewhere else, or not an ordinary wiki note.

**Nothing is edited unless you switch corrections on.** With the switch off, every correction that passes the checks is queued in
`memory/dream/QUEUE.md` for you, exactly like the other findings, and no note changes.

```bash
python3 scripts/dream/corrections_switch.py on        # corrections may be applied (at most 5 a night)
python3 scripts/dream/corrections_switch.py off       # back to queue-only
python3 scripts/dream/corrections_switch.py status
```

The switch is a file in the state folder (`~/.local/state/talos/<agent>-<id>/dream-corrections.on`), next to the seal key, where the
restricted night job cannot write, so the model cannot turn it on. When it is on, `apply.py` applies a correction only if its
confidence is `high`, it passes `verify_corrections.py` (no model) **again right before the edit**, and fewer than the nightly cap
were applied; the rest are queued. Before each edit the old note is copied to `memory/dream/<date>/preimage/` and the ledger
(`applied.json`, key `corrections`) is written; the note is then replaced atomically, never through a link, with its line endings
kept. Each ledger record is sealed with the same key as `verified.json`, and `revert.py` refuses a record whose seal is missing or
wrong. A correction that was ever applied or reverted is never applied again (also tracked in an append-only log in the state folder,
matched by note and old text with spacing and line endings ignored).

Settings live in `dream-config.json` in the same state folder (every key is optional; a wrong value falls back to its default):

```json
{"corrections": {"cap": 5, "target_folders": ["wiki/concepts"], "evidence_folders": ["wiki", "memory"]},
 "frozen": {"folders": ["wiki/reviews/*"], "age_folders": ["wiki/meetings/*"], "dated_name_days": 30, "untouched_days": 90,
            "statuses": ["superseded", "archived", "retired"]}}
```

**Frozen notes** are never edited, and their queue items are rejected: a note in a `frozen.folders` pattern, one whose dated file
name is older than `dated_name_days`, one untouched for more than `untouched_days`, or one whose `status:` is superseded, archived or
retired. The two day rules look ONLY at notes in `age_folders` (when you give none, in `frozen.folders`), never at the whole wiki; 0
turns each off, and 0 is the default. **What freezing does to the queue:** a frozen note gets no link and no correction, and a queue item
about it is held by the gate and rejected by the recheck. So never freeze the notes that are likely to hold a stale fact (an
"untouched for a week" rule over the whole wiki would hold back exactly those); keep the day rules for folders of dated records you
want left alone. The same rule is used by the queue recheck and the queue gate.

A correction may also add at most `corrections.max_added` (default 400) characters, and any URL or `[[link]]` it adds, like any date or
number it adds, has to be in the evidence quote; it may not add the timeline marker, a heading line or a `---` line.

**The night job does not propose corrections yet.** Nothing in it writes `corrections.json`, so switching the corrections on changes
nothing until a later update adds that step. To use the pipeline, put a list of corrections
(`id`, `target_path`, `old`, `new`, `evidence_quote`, `evidence_path`, `evidence_date`, `confidence`, `reason`) in the run folder;
`python3 scripts/dream/verify_corrections.py` shows which pass and why the others do not.

**Undo** a night's corrections with the same command as links: `python3 scripts/dream/revert.py <date>`. A note unchanged since the
edit is restored byte for byte; one you edited since only has the new text swapped back for the old. If neither is safe, or a record's
seal does not check out, the note is left alone, a line says why, and the ledger stays; nothing else (no links) is undone until you
run it again with the problem fixed, or run it with `--leave-refused` to keep those corrections in the note and undo the rest.

A supersession (a newer note replaces an older statement) is queued as a stale fact about the one quoted line, unless the extractor
marks it `scope: note`; only then is the whole note treated as replaced.

## Reviewing each morning

1. `memory/dream/<date>/digest.txt` is one line, e.g. `Dream: 6 links added, 2 stale facts queued (...)`. Your morning brief can read it.
2. `memory/dream/QUEUE.md` holds the items for you. Handle one, tick `[x]`. Entries are never added twice.
3. Links the script added are tagged `(dream YYYY-MM-DD)` in the note, so `grep -rn "(dream 2026-" wiki/` finds them all.

## Undoing a night

```bash
python3 scripts/dream/revert.py 2026-10-28
```

A note that has not changed since is restored byte for byte from `memory/dream/<date>/preimage/`. A note you edited
since only loses the one bullet. A revert row is added to `wiki/_changelog.md` (the original row stays) and the
ledger is renamed `applied.reverted.json`. Queue items are left for you to tick or delete.

Line endings are kept both ways. A note that is not saved as UTF-8 text never gets a link: the run says which one, and the digest
counts it. If you saved a note that way after the night, the undo leaves it alone, says so, and takes no link out of any note. Save it
as UTF-8 and run the undo again, or add `--leave-refused` to undo the rest without it.

## How a night runs

One `claude -p` session, no sub-agents (a restricted job cannot start any), small on purpose:

1. `collect.py` (no model): changed notes, newest and least-linked first, capped at **12 notes in shards of at most 4**;
   missing-link candidates (Adamic-Adar over the link graph), `wiki-lint.py` hits for those notes, and neighbour
   excerpts from one `recall.py --batch` call. Lexical-only neighbours are fine; if semantic search is off the degradation is
   recorded in `collect.json` under `errors`.
   It also hands the run the **gap-log leads** of the last 14 days (weak searches and notes an agent flagged, see
   `setup/memory-search.md`) in shard 01, records their ids in `gaps.json` so the next night skips them, and counts them in
   `collect.json`. A lead is never evidence: it only says where to look. The job's own `recall.py` call runs with `TALOS_NO_GAPLOG=1`.
2. `budget.py` (no model): how many shards the session may read (at most 4, 300k estimated tokens a night).
3. Pass 1, extract: the session reads each shard and writes `proposals/shard-NN.json`, every proposal with verbatim quotes.
4. `verify_quotes.py` (no model): drops every proposal whose quote is not found verbatim in the cited file.
5. Pass 2, judge: same session, default reject, reads only `verified.json`, writes `judged.json`, spot-checks a sample of drops and rejections.
6. `apply.py` (no model): applies accepted links, queues the rest. `digest.py` writes the one line.

Run folder, `memory/dream/<date>/`: `collect.json`, `shards/`, `proposals/`, `verified.json`, `dropped.json`,
`verify-summary.json`, `judged.json`, `applied.json`, `preimage/`, `run.json`, `digest.txt`.

## What is enforced and what is only instructed

**Enforced by code or by the job's permission list:**
- Only `wiki/**` notes and daily logs are collected; `personal` paths and `.env` are rejected in `collect.py`, `verify_quotes.py` and `apply.py` independently.
- A proposal survives only if its quotes appear verbatim (whitespace and quote-style normalised) in a cited, allowed file. `hallucination_rate` in `verify-summary.json` tracks how often the model made one up.
- `apply.py` accepts only the file `verify_quotes.py` wrote: it carries an HMAC seal whose key lives in the state folder (`~/.local/state/talos/<agent>/dream-seal.key`), outside what the restricted job may read or write. A model that adds or edits a proposal in `verified.json` gets "refusing" and nothing changes.
- The script writes the wiki, not the model: the job's Edit/Write are limited to `memory/dream/`, and the only commands it can run are the five exact ones in its tool list.
- Only `type: link` proposals are ever applied; max 15 a night; duplicates, links into `_*` files and into notes marked `superseded`/`archived` are skipped; everything is logged and reversible.
- Names from your optional private vault (see below) are filtered out of daily-log text before the model sees it and out of every proposal.

**Only instructed (the model can get these wrong):**
- Whether an accepted link is actually a good one. **The same session extracts and judges, which is weaker than a separate judge**: a model reviewing its own proposals shares its own blind spots. The judge pass is told to default to reject, to see only the quotes, and to spot-check its own rejections, and that is all. The quote check proves a proposal is *quoted* correctly, not that it is *right*.
- That the session reads only the shards. The job's Read rule covers the whole agent folder (a rule cannot say "everything except"), so staying out of other files is the prompt's job, not the permission system's.
- That queue items are phrased fairly. Read the quotes, not the claim.

The blast radius of a bad judgement is bounded: at most 15 one-line `## Related` bullets a night, each tagged and revertible. Contradictions and stale facts never change a file.

## Privacy

The job itself never reads a personal vault. If you configured one (`./install.sh --with-vault DIR`, location in
`~/.config/talos/vault-dir`), `collect.py` builds a name filter from the **file names** under `<vault>/people/` and the
lines of `<vault>/_guard-terms.txt`, and drops daily-log lines that mention them. It never opens a vault note. With no
vault the filter is empty and daily logs go through as written, so keep private life out of `memory/YYYY-MM-DD.md` if you
have no vault. Whole-word, case-insensitive; a first name that is also a month or weekday matches only in the possessive form.
The filter is a net, not a wall: a private fact that names nobody in your list still passes.

## Cost

One headless session a night. The shards are small (12 notes at most, about 5-6k characters each) so the estimate is
roughly 50-150k tokens a run, hard-capped by `budget.py` at 300k estimated, and a night with nothing changed costs a few thousand.
Counts toward your normal Claude Code usage like any job. The default model is Sonnet; set `"model": "opus"` for the job in the
Chronos UI for a stronger judge at a higher price.

## Limitations

- It sees only the last day of changes (`collect.py --days N` for humans). A link between two old notes is found only when one of them changes.
- Contradictions and stale facts need both statements inside the shard; neighbours come from search, so a conflict with a note the search did not surface is missed.
- Daily logs are filtered line by line; a fact split across lines can lose its context.
- It does not touch notes' prose, frontmatter, the timeline layer, or `status:`. Marking something superseded is on you.
- Under launchd and Chronos only (macOS); the scripts themselves run anywhere Python 3.9 does.
- A night already applied is not re-collected (`collect.py --force` overrides; run `revert.py` first).
