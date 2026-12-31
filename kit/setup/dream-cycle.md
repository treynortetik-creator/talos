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
| Writes to the wiki | `- [[target]] - reason (dream YYYY-MM-DD)` bullets in the `## Related` section of an existing note (a `## Related` section is added if the note has none), above any `<!-- TIMELINE:APPEND-ONLY -->` separator, at most 15 a night, plus checked corrections when enabled and a record in `wiki/_changelog.md` |
| Writes elsewhere | `memory/dream/` only: the run folders, `QUEUE.md`, and the ledger |
| Sends | nothing. No message, mail or post. `notify` is `failure`, so you hear about it only when a run fails |

Findings that need review stay in
`memory/dream/QUEUE.md` as an unchecked item with the two verbatim quotes, `file:line`, and a proposed action.
Nothing reads that file to edit anything. It is a to-do list for you.

Before it queues anything, `apply.py` looks again at the open items in `QUEUE.md`: an item whose quote or target note is gone is cleared
(logged in `memory/dream/QUEUE-cleared-<date>.md`), one whose note is now `superseded` or `archived` is rejected, a repeat is dropped. If you
edited the queue meanwhile, nothing is rewritten that night.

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
Links are then queued like everything else and nothing is applied. This also pauses corrections. Delete the file to resume changes.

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

The switch is a file in the state folder, where the restricted night job cannot write. A correction is applied only if its confidence is `high`
and it passes `verify_corrections.py` again right before the edit. Each edit is logged, sealed and reversible, and one that was ever applied or
reverted is never applied again.

Settings live in `dream-config.json` in `~/.local/state/talos/<agent>-<id>/` (every key is optional; a wrong value falls back to its default):

```json
{"corrections": {"cap": 5, "target_folders": ["wiki/concepts"], "evidence_folders": ["wiki", "memory"]},
 "frozen": {"folders": ["wiki/reviews/*"], "age_folders": ["wiki/meetings/*"], "dated_name_days": 30, "untouched_days": 90,
            "statuses": ["superseded", "archived", "retired"]}}
```

**Frozen notes** are never edited, and their queue items are rejected: a note in a `frozen.folders` pattern, one whose dated file
name is older than `dated_name_days`, one untouched for more than `untouched_days`, or one whose `status:` is superseded, archived or
retired. The two day rules look ONLY at notes in `age_folders` (when you give none, in `frozen.folders`), never at the whole wiki; 0
turns each off, and 0 is the default. **What freezing does to the queue:** a frozen note gets no link and no correction, and a queue item
about it is held by the gate and rejected by the recheck. So never freeze the notes that are likely to hold a stale fact.

A correction may also add at most `corrections.max_added` (default 400) characters, and any URL or `[[link]]` it adds, like any date or
number it adds, has to be in the evidence quote; it may not add the timeline marker, a heading line or a `---` line.

The same night run can propose up to three fixes. It checks recent feedback, dated lessons and searches that came up short.
If you start a message with “Correction:” or “Actually,” or “No,” and name a shared note, the app can flag that note
even if it already showed it. It keeps only the latest matching note paths per thread and the time of the correction.
The night run considers those hints for three days. It can check older notes even when nothing changed that day.

A hint alone can never change a note. Each proposed fix in `corrections.json` must match both quotes in a verified finding
accepted on the second pass. It keeps the original sentence and adds at most 200 characters. The usual switches and lower
limits still apply. Uncertain findings stay in the local review file.

**Undo** a night's corrections with the same command as links: `python3 scripts/dream/revert.py <date>`. A note unchanged since the
edit is restored byte for byte; one you edited since only has the new text swapped back for the old. If neither is safe, or a record's
seal does not check out, the note is left alone, a line says why, and the ledger stays; nothing else (no links) is undone until you
run it again with the problem fixed, or run it with `--leave-refused` to keep those corrections in the note and undo the rest.

## Reviewing each morning

1. When the morning brief runs after a change, it starts with one line, for example “I updated 2 notes overnight. Say ‘Undo note changes for 2026-12-28.’” Ask in your main chat to undo that night’s links and corrections together. The detailed summary stays in `memory/dream/<date>/digest.txt`.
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

The scheduler gathers the notes first. If there's nothing to review, it saves the summary and stops, without Claude. If it can't gather the notes, it tries once more, then reports that the check failed. A job whose instructions you changed goes to Claude every night, which gathers the notes itself.

When there is work, one `claude -p` session reviews at most **12 changed notes in shards of at most 4**. Scripts collect, check the quotes and
apply; the session only proposes and then judges. The steps are in the job's `prompt.md`; each night leaves its files in `memory/dream/<date>/`.

## What is enforced and what is only instructed

**Enforced by code or by the job's permission list:**
- Only `wiki/**` notes and daily logs are collected; `personal` paths and `.env` are rejected in `collect.py`, `verify_quotes.py` and `apply.py` independently.
- A proposal survives only if its quotes appear verbatim (whitespace and quote-style normalized) in a cited, allowed file. `hallucination_rate` in `verify-summary.json` tracks how often the model made one up.
- `apply.py` accepts only the file `verify_quotes.py` wrote: it carries an HMAC seal whose key lives in the state folder (`~/.local/state/talos/<agent>/dream-seal.key`), outside what the restricted job may read or write. A model that adds or edits a proposal in `verified.json` gets "refusing" and nothing changes.
- The script writes the wiki, not the model: the job's Edit/Write are limited to `memory/dream/`, and the only commands it can run are the five exact ones in its tool list.
- Up to 15 links and, if enabled, three checked corrections can be applied each night. For links, duplicates, links into `_*` files and into notes marked `superseded`/`archived` are skipped; everything is logged and reversible.
- Names from your optional private vault (see below) are filtered out of daily-log text before the model sees it and out of every proposal.

**Only instructed (the model can get these wrong):**
- Whether an accepted link is actually a good one. **The same session extracts and judges, which is weaker than a separate judge.** The quote check proves a proposal is *quoted* correctly, not that it is *right*.
- That the session reads only the shards. The job's Read rule covers the whole agent folder (a rule cannot say "everything except"), so staying out of other files is the prompt's job, not the permission system's.
- That queue items are phrased fairly. Read the quotes, not the claim.

The quote check cannot tell whether a newer fact really replaces the old one. You can undo a night’s changes together.

## Privacy

The job itself never reads a personal vault. If you configured one (`./install.sh --with-vault DIR`, location in
`~/.config/talos/vault-dir`), `collect.py` builds a name filter from the **file names** under `<vault>/people/` and the
lines of `<vault>/_guard-terms.txt`, and drops daily-log lines that mention them. It never opens a vault note. With no
vault the filter is empty and daily logs go through as written, so keep private life out of `memory/YYYY-MM-DD.md` if you
have no vault. Whole-word, case-insensitive; a first name that is also a month or weekday matches only in the possessive form.
The filter is a net, not a wall: a private fact that names nobody in your list still passes.

## Cost

The new instructions add 86 words at night and 29 in the morning. A night can also read up to 72 words of new hints and 200 words of related excerpts, plus file names and labels. A night with only hints can now run the existing checks.

The shards are small (12 notes at most, about 5-6k characters each) so the estimate is
roughly 50-150k tokens a session, hard-capped by `budget.py` at 300k estimated.
Counts toward your normal Claude Code usage like any job. The default model is Sonnet; set `"model": "opus"` for the job in the
Chronos UI for a stronger judge at a higher price.

## Limitations

- It checks the last day of changes and a limited selection of older notes related to feedback and searches.
- Corrections leave the note header, timeline and status alone.
- On Linux the job is registered only with full access; the scripts themselves run anywhere Python 3.9 does.
- A night already applied is not re-collected (`collect.py --force` overrides; run `revert.py` first).
