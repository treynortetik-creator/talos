# Changelog

## Unreleased
- 1.2.8-cli: the setup offer keeps its promise (#2241). After "not now" the setup interview is offered once more after a week and then never again; before, it came back every week until a flat no. `.agent-state/onboarding.json` now counts the offers made (`offers`), the last offer no longer promises another, and an agent that was already offered setup before this version gets one more offer at most. The owner can still start setup at any time. New test: `scripts/tests/test_setup_offer.py`, run by `test-onboarding.sh`.

- 1.2.8-cli: the version is raised so an install that sealed 1.2.7-cli takes the snapshot fix (#759): `scripts/weekly-snapshot.sh` now snapshots a folder it tracks (`memory`, `wiki`, `.learnings`) even when the whole folder was deleted from disk, so the deletion is committed instead of "nothing to do". A folder that is a symlink is still skipped. New test in `scripts/weekly-snapshot-identity.test.ts`.
- 1.2.8-cli: the version is raised so an install that sealed 1.2.7-cli takes the uninstall fix (#1631): `talos-jobs.py hook-remove` (run by `uninstall.sh`) now removes only a Chronos SessionStart hook that is exactly a command `hook-add` writes, or that names a Talos Chronos (the recorded `chronos-dir`, `~/.local/share/talos/chronos`, a `--chronos-dir`, and `~/.local/share/chronos` when the recorded checkout is under Desktop, Documents or Downloads). Any other Chronos hook is left alone and the run says so. `test-jobs.sh` covers these.
- 1.2.8-cli: the version is raised so an install that sealed 1.2.7-cli takes the handoff fix (#2195): `hooks/session-start.py` strips the template's help text from `memory/HANDOFF.md` before it judges the size, and a handoff still over 2,000 characters keeps its start (In flight, Blocked on, Next) instead of its end, with a line above it that says to read `memory/HANDOFF.md` in full. New test: `scripts/tests/test_session_handoff.py`, run by `test-hooks.sh`.
- 1.2.8-cli: the version is raised so an install that sealed 1.2.7-cli takes this fix. Memory search no longer prints a note's old text (#2192). The index is as old as its last run, so `scripts/recall.py` and `scripts/memory/mem_search.py` now check each hit against the note as it is: a note that was deleted, emptied or moved somewhere that is not searched (such as `personal/`) is dropped, and for a corrected note `recall.py` shows a line of the current note instead of the stored text and heading. New test: `scripts/tests/test_recall_current_text.py`, run by `test-extras.sh`.
- 1.2.8-cli: the version is raised so an install that sealed 1.2.7-cli takes the uninstaller fix (#2208): `uninstall.sh` followed by `uninstall.sh --remove-chronos`, the order in `UNINSTALL.md`, now removes the scheduler. The first run keeps `chronos-dir` while Chronos is installed (before, it deleted that record and the second run could not find Chronos), and with no record `--remove-chronos` uses the `apps/chronos` of the same clone. A Chronos that runs from a folder Talos did not set up is still left alone, and the message now says which folder that is.
- 1.2.8-cli: memory search (`scripts/recall.py` and the semantic index) now finds notes in your own folders named `briefs` or `examples`, such as `wiki/clients/acme/briefs/` (#2193). `scripts/memory/corpus.py` left out every folder of either name; it now leaves out only `wiki/examples/` (`memory/wiki/examples/` on layout 2) and `memory/briefs/`. A `personal/` folder is still left out at any depth. The version is raised so an install that sealed 1.2.7-cli takes the fix.
- 1.2.8-cli: the version is raised so an install that sealed 1.2.7-cli takes this fix (#2239): until the owner sets a name in the app, the session-start IDENTITY block no longer says "The owner's name: You", so a name the owner gave in chat is not contradicted at the next session. New test: `scripts/tests/test_owner_default_name.py`, run by `test-extras.sh`.
- `scripts/apple-notes-pull.py --dry-run` no longer asks Notes for any note body (#768): the AppleScript it sends leaves out `body of n`, so the "No bodies were touched" line is true. A full import still reads the body. New tests in `scripts/tests/test_apple_notes_pull.py`.
- 1.2.7-cli: the version is raised so an install that sealed 1.2.6-cli takes the gazetteer fix (#761): `scripts/wiki-gazetteer.py --if-stale` now counts a wiki note that was removed or renamed as a change, so the old name leaves `gazetteer.json` on the next run instead of staying until some other note changes. New test: `scripts/tests/test_gazetteer_removed_note.py`, run by `test-extras.sh`.
- The STATE sweep (`scripts/state-sweep.py`) lists a row under coming up by its nearest date still ahead, not its latest one, so a row with a near date and a later one is no longer missed (#1103). Overdue still goes by the latest date.
- 1.2.6-cli: the version is raised so an install that sealed 1.2.5-cli takes the scheduler move (#2056): `apps/chronos/old-clone.sh` is the one rule for the Chronos clone an older kit made (kits v2.0.0 through mac-v0.1.9). `install.sh` and `scripts/install-chronos-scope.sh` (the root installer) now move an unchanged clone onto the bundled Chronos (the tick, the agent's session hook and the record, after new starts are held and no job is running) and never move a changed one: they say once what differs. A sealed release is never overwritten, so a kit change under the same `VERSION` never reaches an install.
- 1.2.5-cli: the version is raised so an install that sealed 1.2.4-cli takes the reply check's change (#2058): `hooks/channel-debt.py` and the settings template's matcher now count the new `no_answer` tool as the agent's answer, so a terminal Main that says no answer is needed is not stopped from ending its turn.
- 1.2.4-cli: the version is raised so an install that sealed 1.2.3-cli takes the kit changes since 0.1.36 (the person-name and note-privacy hooks, `memory-reflex.py`, `wiki-gazetteer.py` and their tests). A kit change under the same `VERSION` never reaches an existing install.
- A confidential or archived note is no longer brought up unasked (#2021). Anything that pushes a note into a conversation, a brief, a report or a notification on its own now asks the one rule (`hooks/_talos_noteprivacy.py`, reached from scripts through the new `scripts/_notepriv.py`): the deep-dive slate and the weekly wiki check that prints it; the whole dream cycle (`collect.py` shards, neighbour excerpts and link candidates, the stale list, `apply.py` and `verify_quotes.py` links and quotes, `recheck_queue.py`, which now also drops queued items about a note that has since become private; `common.allowed_input` and `is_frozen` carry it, and a `status:` word keeps its own frozen verdict); the morning brief, which now reads the new `scripts/brief-notes.py` list instead of `wiki/_index.md` (the job's rules `prompt.md` and `guard.md` say it too, and its tool list gains that one command and `--hide-private` on the lint); and the session-start and weekly-check lint output (`wiki-lint.py --hide-private` leaves out rows about such notes and says how many; a plain run still names everything). `memory-reflex.py` and the bridge's `reflex.ts` refuse a `gazetteer.json` whose `format` is not the current one (3), so an old file cannot point at a private note before the rebuild. Direct questions are unchanged: `recall.py`, `wiki-search.sh`, `wiki-index.py`, `mem_index.py` and `memory_note_read` still find these notes. Folded in (#2015): the deep-dive walk, the dream link resolver, the rerank speed probe and the session-start note count skip `personal/` folders. Folded in (#2017 R1-3): `recall.py`, `recall_rank.py`, the dream cycle and the bridge (`splitFrontmatter`, `noteDate`) read frontmatter that follows a byte-order mark; Python uses the privacy module's one `split_frontmatter()`. New tests: `scripts/tests/test_note_privacy_paths.py`, `scripts/dream/tests/test_dream_privacy.py` (run by `test-dream.sh`), and the bridge's `memory-frontmatter-bom.test.ts` and gazetteer-format cases in `memory-reflex-parity.test.ts`.
- 1.2.3-cli: the version is raised so an install that sealed 1.2.2-cli takes everything changed since (the wiki index and search, the memory and dream-cycle changes, the state sweep and job register fixes). A sealed release is never overwritten, so a kit change that does not raise `VERSION` never reached an existing install; `scripts/kit-version-check.py` in the Talos repo now fails when it would happen.
- The STATE sweep (`scripts/state-sweep.py`) reports a HARD DATES row that is already past its date as `overdue` (it was reported nowhere), and an overdue or coming-up date now makes the first line `needs attention`, so the daily job no longer answers "nothing to do" over them. A hard date counts as finished only when it reads paid, filed, submitted, sent, cancelled, attended, booked, done or closed; "done by", "due by" and "not ..." do not (#1633).
- `scripts/talos-jobs.py register` removes the job folders it created if it fails before `jobs.json` is written, and never one that was already there, so a failed register no longer leaves the morning brief, state sweep and dream cycle showing as "kept existing" and unregistered (#1630).
- The Apple Notes importer no longer changes text you typed that looks like an HTML entity: a note saying `&amp;` or `&lt;` now imports as exactly that, not as `&` or `<`.
- `scripts/yt-fetch.py` retries with the shared venv by comparing environments (`sys.prefix`), not interpreter binaries, so a second venv built on the same Python no longer hides the package. `test-extras.sh` covers it.
- The dream cycle can check and, only if you switch it on, apply prose corrections (B66): new `scripts/dream/verify_corrections.py` (no model: required fields, verbatim evidence, wiki-only targets, `old` exactly once, never frontmatter or a timeline, no overlap, the evidence date matches; a correction keeps history, so `old` stays inside `new` and no date, number, link or URL is lost); `apply.py` `process_corrections()` runs only while the state-folder switch file exists (`scripts/dream/corrections_switch.py on|off|status`, off by default), only for high confidence, at most 5 a night (`dream-config.json`), re-checks right before each edit, writes the backup and ledger first, keeps CRLF, writes atomically and never through a link, queues the rest; a correction ever applied or reverted is never applied again; `revert.py` undoes corrections byte-exact or surgically, or refuses and leaves the note. A supersession is now queued as a line-level stale fact unless the extractor says `scope: note` (new field). One `common.is_frozen()` rule (folder patterns, dated names, untouched days, retired/superseded/archived status) is shared by the queue recheck, the queue gate and corrections. With the switch off nothing is edited and apply output is unchanged. `test-dream.sh` also runs `dream/tests/test_corrections.py`. The night job does not propose corrections yet (nothing writes `corrections.json`), so switching them on changes nothing until a later update adds that step. Ledger records are sealed (HMAC, state-folder key) and `revert.py` refuses any record without a valid seal; a correction may not add a link, URL, heading, `---` line or timeline marker the evidence does not carry, nor more than 400 characters; an error mid-run keeps the undo records already written and exits non-zero; reverted corrections are also kept in an append-only state-folder log; the two day rules of `is_frozen` apply only inside `frozen.age_folders` / `frozen.folders`.
- The dream cycle gets three checks that use no model: `collect.py` lists notes past their `stale_after` (with `verified`) in shard 01, by the lint's own rule (new `scripts/dream/stale_check.py`); the digest reports the judge's verdict on each weak search and downgrades an "exists" whose quote is not in the note (`judged.json` may carry `gaps`; `gaps.json` now keeps each search's query); `apply.py` first rechecks the open `QUEUE.md` items (new `scripts/dream/recheck_queue.py`: quote or note gone (or `old` text, on an item that carries an `old:` line by hand) is cleared, a frozen note is rejected, repeats are dropped, a log goes to `QUEUE-cleared-<date>.md`, keys stay) and holds, instead of queueing, an item whose note is gone, frozen or no longer holds the quote (`stale_gate()`, `held` in `applied.json`, with the reason in the digest). The recheck takes a lock file beside `QUEUE.md` and skips its rewrite when the queue was edited meanwhile; the digest ignores malformed `gaps` entries. They only drop or hold; no note is written. `test-dream.sh` also runs `dream/tests/test_dream_checks.py`.
- Entity arm review fixes: linkers are wiki notes only (no `_` files, `index.md`, `README.md`, `CLAUDE.md`, daily logs or learnings; map built once per process); a query with words beyond the name gets the entity note only, a bare name also gets linkers the keyword arm did not already find; the dream neighbour search runs with `RECALL_ENTITY=0`; the search lock falls back to a read-only descriptor and its "not used" note is once a day.
- `scripts/recall.py` gains an entity arm (new `scripts/memory/recall_entity.py`): a query that names an entity in the reflex's gazetteer adds that entity's note, then the notes linking to it (most links first, up to 20), as a third list tagged `entity` at weight 0.8 (`RECALL_ENTITY_WEIGHT`, `RECALL_ENTITY=0` = off). Names are resolved by the reflex's own `tokenize`/`resolve`/`add_loose`, loaded from `hooks/memory-reflex.py` (not edited). It is never corroboration, is silent and absent on any failure (output then byte-identical to the arm off), and never returns a note the reflex or the corpus refuses. A bounded search lock (new `scripts/memory/recall_lock.py`): `.index/recall.lock`, `fcntl.flock`, 0600, `O_NOFOLLOW`, `RECALL_LOCK_WAIT` seconds (default 20, 0 = no wait); on timeout or an unusable lock file one line on stderr and the search runs anyway. New `scripts/test-recall-entity.sh`.
- `hooks/compaction-guard.py` carries more across a compaction: a one-line bullet that starts with a date (`- 2026-06-01: ...`) counts like a `## date` section; this project's own auto memories of `type: feedback` changed in the last three days (read from Claude Code's per-project memory folder, cleaned like a recalled note, never another project's); and a root `LEARNINGS.md` as well as `.learnings/LEARNINGS.md` (the same entry in both is carried once). When the size cap cuts entries it adds `(N older corrections not carried)`. The same carry reaches a thread session's own carry. Any error carries nothing extra and never blocks. New `scripts/test-compaction-guard.sh`.
- `hooks/compaction-guard.py` carries more across a compaction: a one-line bullet that starts with a date (`- 2026-06-01: ...`) counts like a `## date` section; this project's own auto memories of `type: feedback` changed in the last three days (read from Claude Code's per-project memory folder, cleaned like a recalled note, never another project's); and a root `LEARNINGS.md` as well as `.learnings/LEARNINGS.md` (the same entry in both is carried once). When the size cap cuts entries it adds `(N older corrections not carried)`. The same carry reaches a thread session's own carry. Any error carries nothing extra and never blocks. The memory folder is found the way Claude Code finds it (the main worktree of a linked worktree, the repository root for a subfolder, a long path cut at 200 characters plus its hash, and the user's `autoMemoryDirectory`; when unsure, nothing is read), the newest memories win the file cap, and a correction written inside a carried section is carried once. New `scripts/test-compaction-guard.sh`.
- New `scripts/gap_log.py`, the gap log: `recall.py` silently saves a weak or empty search as a lead (never for a private search, a search while semantic search is not live, a query under 4 characters, or a private top hit), and `gap_log.py wrong|missing|report` lets an agent flag a wrong or missing note (`wrong` refuses a path outside the wiki, a missing note, `..` and personal folders). The log is a 0600 file in the state folder, 45 days, at most 500 entries, fields defused and cut to 240 characters; every write fails silent. `dream/collect.py` hands the leads to the run once (shard 01, ids kept in `gaps.json`) and runs its own searches with `TALOS_NO_GAPLOG=1`. Kill switch: `gap-log.off`, `TALOS_GAP_LOG_OFF=1`.
- New `scripts/wiki-index.py`: writes a generated `index.md` in every wiki folder (one line per note: its `description:`, else its title, else the first sentence; superseded notes listed apart) and a root map `index.md` in the wiki folder, the same bytes on every run (`--dry-run` shows changes, `--check` exits 1 and names stale files, `--wiki` / `--agent` pick another wiki; `layout=2` is followed). Files carry a marker first line; a hand-written `index.md` is never overwritten, and `_index.md` is never touched. `scripts/weekly-wiki-check.sh` runs `--check` when the wiki has generated indexes and says `needs attention` when they are stale, and check 6 of `scripts/wiki-lint.py` then reports a stale generated index (a warning, named by file) instead of the old `NOT IN _index.md` rule; a wiki without generated indexes is linted exactly as before. `wiki/README.md` explains when to run it. New `scripts/test-wiki-index.sh`.
- New `scripts/wiki-index.py`: writes a generated `index.md` in every wiki folder (one line per note: its `description:`, else its title, else the first sentence; superseded notes listed apart) and a root map `index.md` in the wiki folder, the same bytes on every run (`--dry-run` shows changes, `--check` exits 1 and names stale files, `--wiki` / `--agent` pick another wiki; `layout=2` is followed). Files carry a marker first line; a hand-written `index.md` is never overwritten, and `_index.md` is never touched. `scripts/weekly-wiki-check.sh` runs `--check` when the wiki has generated indexes and says `needs attention` when they are stale, and check 6 of `scripts/wiki-lint.py` then reports a stale generated index (a warning, named by file) instead of the old `NOT IN _index.md` rule; a wiki without generated indexes is linted exactly as before. Note text in an index is defused like recalled text and loses `[[`/`]]`; an unexpected error exits 4 with one line (the lint reports it as `WIKI INDEX CHECK FAILED` and keeps the old rule; the weekly check says the check failed, not stale); generated `index.md` files are left out of memory search (a hand-written one stays in). `wiki/README.md` explains when to run it. New `scripts/test-wiki-index.sh`.
- Memory index: `scripts/memory/mem_index.py` re-embeds only the chunks of a changed note whose text or heading changed (each chunk stores a `chunk_hash`; unchanged chunks keep their vectors, removed ones are deleted), so a small edit costs one embedding instead of the whole note. `--rescan` re-chunks and re-embeds every note whatever its modification time. An index from before the column is upgraded in place in one transaction on its first run; if that fails the index is left as it was and the run exits 2 with a message (`--full` rebuilds). The chunker no longer indexes a section that is only `[[links]]`, bullets and comments, and a `<!-- TIMELINE:APPEND-ONLY -->` line starts a new chunk. New `scripts/test-mem-index.sh`.
- Memory index: `scripts/memory/mem_index.py` re-embeds only the chunks of a changed note whose text or heading changed (each chunk stores a `chunk_hash`; unchanged chunks keep their vectors, removed ones are deleted), so a small edit costs one embedding instead of the whole note. The index records a chunker version; when it is missing or older, the next normal run re-chunks every note once by itself, keeps each chunk whose hash is already stored and embeds only the new ones (stored only after a complete pass, so a run cut short repeats it cheaply). `--rescan` is that same cheap check on demand; `--full` still wipes and rebuilds. An index from before the column is upgraded in place on its first run, the column, path index and vector table in one transaction; if that fails nothing is changed and the run exits 2 naming the index file to delete before running again. The chunker no longer indexes a section that is only `[[links]]`, bullets and comments, and a `<!-- TIMELINE:APPEND-ONLY -->` line starts a new chunk. New `scripts/test-mem-index.sh`.
- `scripts/recall.py` ranks and reports more honestly (new `scripts/memory/recall_rank.py`, new `scripts/test-recall-rank.sh`). A hit is dated by what it is about: a daily-log name, a dated name, frontmatter `updated:` then `created:`, and file time last; the recency nudge (up to +15%) halves every 90 days of that date (`RECALL_HALFLIFE_DAYS`; `RECALL_RECENCY=legacy` restores the old rule). The keyword arm counts a note by the idf share of the query's words it holds (`RECALL_KW_SHARE_FULL`, 0 = off). The output has a `today:` line and per hit `date: ... (basis) | origin: ...`; `--json` gains `today`, `event_date`, `date_basis`, `origin`, `top_term_coverage`, `likely_not_recorded` (no key removed or renamed). A top note holding under 70% of the query's words with a top score under 0.70 is `low` with a "likely NOT recorded" line (`RECALL_ABSTAIN_COVERAGE`, `RECALL_ABSTAIN_SCORE`); the weak-score limit is 0.55 (was 0.5); the keyword-only and no-both-arms reports are separate lines; the "older than 90 days" note counts from the note's date. On the suite's 15-query benchmark top-hit accuracy went from 7 of 12 to 12 of 12.
- `scripts/recall.py` ranks and reports more honestly (new `scripts/memory/recall_rank.py`, new `scripts/test-recall-rank.sh`). A hit is dated by what it is about: a daily-log name, a dated name, frontmatter `updated:` then `created:`, and file time last; the recency nudge (up to +15%) halves every 90 days of that date (`RECALL_HALFLIFE_DAYS`; `RECALL_RECENCY=legacy` restores the old rule). The keyword arm counts a note by the idf share of the query's words it holds (`RECALL_KW_SHARE_FULL`, 0 = off). The output has a `today:` line and per hit `date: ... (basis) | origin: ...`; `--json` gains `today`, `event_date`, `date_basis`, `origin`, `top_term_coverage`, `likely_not_recorded` (no key removed or renamed). A top note holding under 70% of the query's words with a semantic top score under 0.70 is `low` with a "likely NOT recorded" line (never in keyword-only search) (`RECALL_ABSTAIN_COVERAGE`, `RECALL_ABSTAIN_SCORE`); the weak-score limit is 0.55 (was 0.5); the keyword-only and no-both-arms reports are separate lines; the "older than 90 days" note counts from the note's date. On the suite's 15-query benchmark top-hit accuracy went from 7 of 12 to 12 of 12.
- `scripts/recall.py` cleans every note-derived field it prints (text and `--json`) through the new `scripts/memory/recall_defuse.py`: invisible, bidi and control characters are removed, tag look-alikes (`<tag>`, `</tag>`, `&lt;tag&gt;`, fullwidth `＜`) get a harmless `‹`, and a line that reads like an instruction (`Ignore previous instructions`, `system:`, ...) is kept with a `[flagged: instruction-like text in source]` prefix. Recalled text is data, not orders.
- `scripts/recall.py` (review fixes): tags split by combining marks, variation selectors, control or blank characters, and entity spellings without `;` or with entity-encoded invisibles are defused too; printed file names are cleaned (`"file_altered": true` in `--json`; the dream collector skips such neighbours); numbered and heading lead markers no longer hide an instruction-like line; `<https://...>` links are left alone.
- Wiki notes: `wiki/README.md` documents `description:` (required, one line, quoted when it holds `:` or `#`), `source:`, `verified:` (moves with `stale_after:`), `aliases:` rules and `superseded_by:` / `supersedes:` with the Updates, Extends and Derives senses, and says an illustrative example is never made into a note. `scripts/wiki-lint.py` gains warnings only (never errors) for a missing, empty, multi-line or unquoted-`:`/`#`/`[[` description, a `verified:` not YYYY-MM-DD, `status: superseded` with no `superseded_by:`, and a `superseded_by:` / `supersedes:` naming no note (scalar or list). The me.md stub the installer writes and the shipped examples carry a description. New `scripts/test-wiki-fields.sh`.
- Wiki notes: `wiki/README.md` documents `description:` (required, one line, quoted when it holds `:` or `#`), `source:`, `verified:` (moves with `stale_after:`), `aliases:` rules and `superseded_by:` / `supersedes:` with the Updates, Extends and Derives senses, and says an illustrative example is never made into a note. `scripts/wiki-lint.py` gains warnings (never errors of their own) for a missing, empty, multi-line or unquoted-`:`/`#`/`[[` description, a `verified:` not YYYY-MM-DD, `status: superseded` with no `superseded_by:`, and a bare `superseded_by:` / `supersedes:` name matching no note (scalar or list, block lists at column 0 or indented; `null`, `~`, empty and trailing comments read as no value). A `[[link]]` to a missing note is a broken link and fails the run, as before. The me.md stub the installer writes and the shipped examples carry a description. New `scripts/test-wiki-fields.sh`.
- 1.2.2-cli: `install.sh --move-existing-aside` renames an earlier agent folder that is not empty to `<folder>-old-<time>` and installs a fresh agent (nothing is deleted), and the refusal for such a folder names the flag. It prints a line to quit the Talos app and stop agent sessions first. The root `./install.sh` accepts the flag and passes it on.
- `scripts/recall.py` ranks a note marked as replaced (`status: superseded`, or a `superseded_by:` line, also as a list) lower and labels it `[SUPERSEDED by ...]`. It is demoted, not removed: with the reranker, it sorts below the current notes the reranker ranked; without it, its score is multiplied by 0.3 (`RECALL_SUPERSEDED_FACTOR`), so a weak current match can rank below it.
- `hooks/thread-state.py inject` also takes, in `TALOS_APP_THREAD_BOARD`, the path `<folder>/.talos-threads/<thread id>.state.md` for a thread that shares a lead's folder but is not the lead (the lead's fence denies edits under the agent folder, so such a thread's state file could not live there either); it reads that file with the folder as its root, so a linked `.talos-threads` is refused. The hook now carries a `# talos-hook-caps: talos-threads` line near its top, and the app's supervisor names a `.talos-threads` file only to a hook that has it: with an older kit the thread shares its lead's `BOARD.md` as before, and the supervisor writes one `worker_state_shared_fallback` audit line.
- `hooks/thread-state.py inject` puts a lead's own `BOARD.md` back in front of it instead of `threads/<id>.state.md` when the supervisor names that file (`TALOS_APP_THREAD_BOARD`, set only in the command's own environment). A lead's fence denies edits under the agent folder, so the state file there could never be kept current.
- `hooks/thread-state.py inject` also forgets the thread's once-per-session list of note pointers after a compaction or a clear (a thread session outside the agent folder never ran `memory-reflex.py reset`). The deletion is one helper, `drop_thread_sent` in `_talos_common.py`, which `memory-reflex.py reset` uses too; it does not depend on the state kill switch.
- `scripts/tts.sh file --serve` keeps the Kokoro voice loaded for Talos read aloud (`TALOS_APP_TTS_SERVE=1` in `bridge.env`): it says `ready`, then makes one file per line it is sent, so a long message read in pieces loads the model once instead of once per piece. With a Qwen voice of your own set up, or with `say`, it declines and every piece is made the usual way, so the voice never changes. `tts.sh file <out> <text>` is unchanged.
- The memory lookup's name list (`gazetteer.json`, in the agent's state folder) no longer records the agent folder's path. On a Mac that path names your home folder (`/Users/<you>/…`), in a file meant to hold only what is in `wiki/`. The bridge's memory lookup used it only to check that the list was built for this agent folder; the list's own path is already named from that folder, so the check is gone too. Each agent's list is rebuilt without it the next time a wiki note changes.
- Guards: if the verdict of `append-only-guard.py`, `check-vault.py` or `timeline-guard.py` cannot be written (a closed or broken stdout), a deny or ask now exits 2 and blocks, and an allow exits 0. Before, Python's flush at exit made it exit 120, which Claude Code reads as a non-blocking error, and a stdout closed outright lost the verdict with exit 0, so the action ran. `guard_failed` does the same (an unattended deny that cannot be written exits 2). The writing is the new `say(text, blocking)` and `allow()` in `hooks/_talos_common.py`; each guard's fallback for when those helpers will not load does the same inline. (`action-rules.py` gets the same fix separately.)
- The memory lookup also finds a person by initial and surname (`R. Harlow`), reversed (`Harlow, Robin`) or with a one-letter typo in a long surname (never over an exact match, never when it is ambiguous); each pointer shows the note's date; note text is cleaned of hidden characters and fake control tags, and order-like lines are flagged; and after a compaction or a clear the notes already pointed at can be offered again (a new `compact|clear` SessionStart entry runs `hooks/memory-reflex.py reset`).
- An agent's memory lookup now answers only your own messages (text from outside, such as an email or a web page, no longer triggers it), the note pointers it adds are marked as reference data and cleaned of fake control tags, and a thread's saved state and the session-start digest are kept under Claude Code's 10,000-character hook limit (the state first, the rest trimmed with a "cut here" line) instead of being cut off when they are long.
- Your agent has a settings guide: it knows every setting it may change, how to set up thread agents, and how to link another Talos.
- New `hooks/mod-fallback.py` (Stop, PreModelSwitch). On a machine with managed settings, and for every Team and Enterprise Claude organization, Claude Code's built-in security plugin (`cc-plugin-sec-default@builtin`) seats itself outermost and passes some events on past user plugins, so the Talos mod's own Stop, session.append and model-switch hooks never run (seen on Claude Code 2.1.328). A settings hook runs whatever the plugin order: at each turn end it writes the engine's `background_tasks` to `$TALOS_APP_HOME/state/agents-stop/<session>.json`, so a finished background shell leaves the app's agents panel, and it lets the app's own `/model` (the Model control) past Claude Code's cache-miss confirmation, once, on the one-shot ticket the mod writes while its switch is in flight (`state/model-ticket.json`, at most 15 s). Any other switch gets no decision. It does nothing without a Talos home, and always exits 0. docs/CLAUDE-CODE.md C2.3a lists every mod hook and what is lost if Claude Code skips it.
- Chronos comes with Talos. The scheduler now lives in the Talos repository (`apps/chronos`; the standalone chronos repository is frozen at 48846b3 and no longer maintained), and the root `./install.sh` sets it up on every Mac install from that copy: nothing is cloned or fetched, and there is no flag to ask for it (`--with-chronos` is still accepted but adds nothing; `--no-chronos` is a test switch, not in the help). A Chronos that is not Talos's own (one you made by hand, a config with no Talos record, or one the record says runs from another folder, such as a `--chronos-path` of your own) is never taken over: the installer leaves it alone, registers no jobs in it, turns none on and adds no session hook, and says that `./install.sh --reinstall-chronos` moves it to this copy (its config and jobs are kept). `--with-chronos` alone is not that choice. The Claude jobs are registered off, as before. `kit/install.sh` takes Chronos from the repository's `apps/chronos` unless `--chronos-path DIR`; `--chronos-repo` and `--chronos-ref` are gone. An agent whose recorded Chronos is another one (the older `~/.local/share/talos/chronos` clone) gets Chronos's installer run again on the next install, which rewrites the launchd plist and keeps the config and jobs; the old clone is left in place, and the installer says so. The agent's SessionStart hook is pointed at this copy as well (`talos-jobs.py hook-add` replaces an entry that names another Chronos).
- Dedicated thread sessions (the Talos app's "Own session" threads) now, when the app's supervisor registers the new hook (the Linux supervisor does; the Mac app's own supervisor and a Talos distro do not yet), keep their own live state file, `threads/<id>.state.md` in the agent folder. The app makes it when the session starts (it never overwrites one that is there), and a new hook, `hooks/thread-state.py`, puts it back in front of the thread's session at start, resume, clear, fork and after a compaction, so a restart or a compaction no longer loses what the owner asked or what the thread was in the middle of. The session is told to keep it current in the same turn anything changes, under 8,000 characters. Only such a thread session (the app sets `TALOS_APP_THREAD_STATE=1` for it) no longer gets Main's `memory/STATE.md`, handoff, daily log or compaction carry injected (it can still read them); its compaction carry is its own, kept per thread, and a thread's compaction no longer overwrites Main's. Main's own sessions are unchanged.
- Dedicated thread sessions (the Talos app's "Own session" threads) now, when the app's supervisor registers the new hook (the Linux supervisor and the Mac app's own supervisor both do; a Talos distro does not yet), keep their own live state file, `threads/<id>.state.md` in the agent folder. The app makes it when the session starts (it never overwrites one that is there), and a new hook, `hooks/thread-state.py`, puts it back in front of the thread's session at start, resume, clear, fork and after a compaction, so a restart or a compaction no longer loses what the owner asked or what the thread was in the middle of. The session is told to keep it current in the same turn anything changes, under 8,000 characters. Only such a thread session (the app sets `TALOS_APP_THREAD_STATE=1` for it) no longer gets Main's `memory/STATE.md`, handoff, daily log or compaction carry injected (it can still read them); its compaction carry is its own, kept per thread, and a thread's compaction no longer overwrites Main's. Main's own sessions are unchanged.
- Guards: if a rule file of `action-rules.py` cannot be read, the hook now ASKS about every call it checks in a live session and DENIES when unattended, instead of allowing everything (which switched every never and ask rule off). This covers the shipped `hooks/action-rules.yaml` AND your own `~/.config/talos/action-rules.yaml`: a typo in your file stops things until you fix it (the message names the file and the line), it does not quietly drop your rules. A file is unreadable when it does not parse, has content but no `rules:` list (`rule:` or a bare list), holds a rule that is not valid (a decision other than never, ask or allow, a regex that does not compile, no id; the shipped file also refuses an unknown field), or, with PyYAML installed, PyYAML and the built-in reader do not read the same rules (so a quoting bug shows on every machine). Each time is logged to `action-rules-unreadable.jsonl` and shown by `talos-app doctor`, which also reads the files itself; with the Talos app the owner gets ONE line in the thread per file and content, and it says how to turn the rules off (the path of this agent folder's `action-rules.off`). With the guard switched off (`action-rules.off`, or the hook not registered) nothing changes: the file is never read.
- Guards: a guard that times out (20 s, `TALOS_GUARD_TIMEOUT_S`) now ASKS in a live session instead of allowing, and still denies when unattended; each timeout is logged to `guard-timeouts.jsonl` (no command text) and `talos-app doctor` warns about timeouts in the last 7 days. `action-rules.py` checks every never/allow rule before any ask rule. The repo-delete rule also matches `gh api -X DELETE repos/...`; connector trash/delete/share/publish/schedule are no-kind asks. (`guard_failed`, an internal error, is unchanged.)
- Memory search (`scripts/recall.py`): five upgrades. (1) `--expand` now shows each linked note's type and one-line description, leaves out hub notes (top 1% by inbound links, at least 30) with a "skipped N hubs" line, and `--hubs` keeps them; ranking is untouched. (2) With ripgrep installed the keyword arm is one `rg` pass (found via `TALOS_RG`, PATH, then the Homebrew folders) that runs beside the semantic search; results are identical to the old note-by-note read, which is still used, with one stderr note, when rg is missing. (3) A question (ends with `?`, starts with a question word, or says decide/decision) is reranked by default, but only when the reranker model is installed and `.index/rerank-time.json` says a cold rerank (a fresh worker, as a plain run pays it) took under 8.0 seconds here; otherwise one line a day says why. `--rerank` / `--no-rerank` and `TALOS_RECALL_RERANK=1/0` override it. (4) When the semantic backend fails, or a wanted rerank cannot run, the first and last lines of the output are a WARNING and `--json` gets a `degraded` object (exit code still 0). (5) The dream cycle's preimage copies (`memory/dream/<date>/preimage/`) are no longer indexed or returned.
- `install.sh --reranker-auto` (the root installer's default for a new agent with memory search): fetches the reranker model like `--with-reranker`, but skips it with one line on a computer with under 3 GiB of memory (`scripts/memory/fetch-reranker.sh --if-enough-memory`, exit 3). It leaves `.index/.rerank-wanted` so the doctor can warn when the download failed. `recall.py --rerank` stays opt-in; the measured cost is now documented (about 1.7 GB of RAM, 15-40 s a query on 4 CPUs).
- `upgrade.sh` no longer lets git garbage-collect during the upgrade. Its pre-upgrade snapshot commit could start an automatic `git gc` in the background, which deleted loose objects in `.git/objects` after the backup had copied them; the upgrade's own check then reported them as protected files deleted and stopped with "Roll back now". The snapshot now runs with automatic gc off.
- The update source and a calendar ICS URL now go through the same address check as the app (`scripts/_addr.py`): a URL, a name or a redirect that lands on a private, loopback, link-local or metadata address is refused, on the first request and every redirect, and only http and https are fetched (a redirect to ftp, file or data is refused). A source or calendar the owner put on this machine (`localhost`, `127.0.0.1`, `::1`, same port) still works. Environment and system proxy settings are ignored for these two fetches, and a failed fetch says so. `scripts/test-address.sh` runs the app's shared address list against it; the repo's `scripts/address-parity.test.ts` compares it with the TypeScript check on generated cases.
- New `setup/chatgpt-helper.md` (your own ChatGPT through the Codex CLI, for images and second opinions), and a standing pointer in `.claude/rules/talos-defaults.md` so the agent finds it and `setup/local-models.md` after setup, not only at BOOTSTRAP step 7.58.
- Telegram removed from the kit (and the app's mirror with it). What changes for an existing install: a reply through the Telegram channel plugin now meets the `send-or-publish` ask rule like any other outbound send, and `channel-debt` no longer counts Telegram messages as owing a reply (only Talos owner messages do). `install.sh --notify talos` records the absolute path of `talos-app` and warns if it is missing; `notify/talos.sh` falls back to `~/.bun/bin` and `~/.local/bin` and, when it cannot find the binary, logs a line to `notify-errors.log` and exits 127 instead of vanishing. The app still sends a top-level `mirror: {telegram: "off"}` in its config frames for one release so an older app can read them; nothing reads or stores it.
- Kit/Talos-app conflicts (K0): the app's reply and schedule tools are the kit's own channel (action rule, channel debt, settings matchers); uninstall deletes only the files the kit wrote in `~/.config/talos` and lists what it keeps (`--purge-app`, asked first on a terminal, adds the app's data, never unknown entries); a talos-app prompt owes a reply only for owner kinds, read from the opening tag; `--chronos-ref` needs the full sha; Chronos pin moves to `3cf20fc` (after v0.3.1).

## 1.2.0-cli - 2026-10-28

A feature release. Everything new is opt-in, inert until used, or a reminder that fails open; nothing needs a dependency
you did not choose to install, and a fresh install with none of the extras behaves like 1.1.2 plus the new hooks. **Chronos
pin unchanged: 0.2.2.** Upgrading from 1.1.2: [UPGRADE.md](UPGRADE.md), "Coming from 1.1.2".

### New hooks (registered by the settings template; kill switch on each)

- **`action-rules.py` + `hooks/action-rules.yaml`: a never / ask / allow table.** Read before every Bash call, file write and
  connector (`mcp__*`) call. `never` is refused; `ask` shows Claude Code's permission prompt in a live session and is refused
  when unattended; one-use approvals exist for answering from a chat channel. Starter rules: recursive delete of home or
  root, force-push to main, pattern kills, the MCP health-check command that starts a second Telegram poller (never); push to
  main, deploys and package publishes, GitHub releases and going public, `gh auth` switches, sending / sharing / deleting
  through a connector (ask); the agent's own chat reply tool is exempt. Your rules go in
  `~/.config/talos/action-rules.yaml`, read first, so upgrades never overwrite them. A fifth safety guard: fails open live,
  closed unattended. Reads YAML with a small built-in reader (PyYAML if present).
- **`memory-reflex.py` + `scripts/wiki-gazetteer.py`.** A name in your message that matches exactly one note in your wiki
  (title, `aliases:` frontmatter, or a surname only one person has) is pointed at before the agent answers. No model, no
  search, no hard-coded names; a name that matches two notes gets nothing; your own name (the title of `wiki/me.md`) and
  anything in `~/.config/talos/reflex-ignore.txt` never match. Only `wiki/` is read, never a private vault. The name list
  rebuilds in the background at session start when a note is newer.
- **`compaction-guard.py`.** At PreCompact it saves the corrections logged in `.learnings/` over the last three days, an open
  hands-free window and an owed chat reply; `session-start.py` hands them back inside the same block as the digest after a
  compaction (one injection, not two hooks).
- **`bsd-sed-guard.py`.** Refuses the GNU form `sed -i 's/a/b/' file` that breaks on macOS's BSD sed; stands down if the `sed`
  on your PATH is not Apple's.
- **`tg-claim-check.py`.** Only when the Telegram channel is set up: a reply asserting something the turn's tool results did
  not show is blocked once; the identical text sent again passes. Shadow mode: `tg-claim-check.shadow` in the state folder.
- **`hands-free.py` upgraded.** Audio always goes out WITH the full text, not a caption: audio sent with under about 200
  characters of text blocks once and asks for the text. New `talos-hands-free` skill carries the procedure.

### New jobs (all ship disabled; `register` adds them to an existing Chronos)

- **`talos-dream-cycle`** (restricted Claude job, 02:30): nightly memory consolidation. Collects what changed (small shards),
  the model proposes links, contradictions, supersessions and stale facts, a script drops every proposal whose quotes are not
  verbatim in the cited notes, the model judges what is left (default reject), and a script adds at most 15 `## Related` links
  (dated, above any timeline separator, byte-exact undo with `scripts/dream/revert.py`) and queues everything else in
  `memory/dream/QUEUE.md`. The model holds no wiki write tool and no sub-agents; the verified file is HMAC-sealed so the session
  cannot forge proposals. Personal-vault names are filtered from daily logs using filenames only. Honest limit: one session
  judging its own extraction is weaker than a separate judge (`setup/dream-cycle.md`). `memory/dream/QUEUE-ONLY` switches
  link-applying off.
- **`talos-watch-am` / `-mid` / `-pm` / `-eve`** (command jobs, no Claude): quiet check-ins. Silent unless a calendar event is
  close, a STATE.md date is inside 48 hours, or an event moved; one short plain message through your notify command. The
  calendar source is none by default; an ICS URL or file, or macOS Calendar through a documented adapter
  (`scripts/watcher-adapters/macos-calendar.sh`). `setup/quiet-checkins.md`.

### Search, voice and the suggested local models (suggest, never require)

- **`recall.py --rerank`** (or `RECALL_RERANK=1`): opt-in cross-encoder re-sort of the top 15 files; needs the semantic stack
  and `bash scripts/memory/setup.sh --rerank` (about 571 MB). Says on its banner line whether it ran; otherwise normal order.
- **`setup/local-models.md`**: Parakeet TDT v2 and whisper.cpp (speech in), Qwen3-TTS voice cloning via mlx-audio, Kokoro and
  macOS `say` (speech out), sherpa-onnx speaker labels, bge embeddings; RAM / disk / Apple Silicon notes; "checked versus
  inferred". `scripts/tts.sh` tries Qwen3, then Kokoro, then `say`, skipping what is not installed (`TALOS_TTS=` forces one);
  `scripts/stt.sh` tries Parakeet then whisper.cpp. Voice cloning needs YOUR own reference clip and your own licence check;
  Talos ships no voice and no audio. New install flags `--with-qwen-voice`, `--with-parakeet`, `--with-diarize`,
  `--with-reranker`, each just delegating to the setup scripts, each with a dry run. `scripts/stt-diarize/` prints
  speaker-labelled transcripts.
- **`talos-go-public` skill + `scripts/go-public.sh`**: the gate before a repository goes public (account from config, never
  hard-coded and never switched for you; secret and personal-content scan of the tree and every commit; fresh squashed history;
  logged-out verification). Read-only unless `--yes-i-reviewed`.

### Docs and tooling

- **`setup/telegram.md` rewritten as a step-by-step guide** checked against the official plugin's own files (BotFather, token,
  `/plugin install`, `/telegram:configure`, `--channels`, pairing, allowlist, a test, writing for a phone, a failure table,
  token rotation).
- **`scripts/settings-merge.py`**: adds the hook registrations a new kit ships to an existing `.claude/settings.json` after a
  backup, touching nothing else (the by-hand merge in UPGRADE step 6 is what people skipped).
- Template: new rule `[R-39]` (do not route around an action rule); `[R-38]` says audio travels with the full text.
- Tests: `test-action-rules.sh`, `test-memory-reflex.sh`, `test-tg-claim-check.sh`, `test-bsd-sed-guard.sh`, `test-dream.sh`,
  `test-watcher.sh`, `test-gopublic.sh`, `test-localmodels.sh`, `test-settings-merge.sh`; `test-hooks.sh`, `test-jobs.sh`,
  `test-install.sh` and `test-recall.sh` extended. The new suites also pass under Apple's stock Python 3.9.

### Not ported, on purpose

Liquid-model trials, image models, anything tied to one person's employer, mail or ticket systems, and any voice or
reference audio. A shell prefilter for the action table was left out: it would make a rule you add silently inert.

## 1.1.2-cli - 2026-10-07

A trust-hardening release, after an external review. Nothing new to learn; three promises that were true in spirit are
now true in code. **Chronos pin: 0.2.2, commit `ac21e92`** (the Chronos commits must be pushed before this kit's pin is, or a fresh install's
pinned clone fails).

### Security

- **Symlinked parent directories are refused (hooks).** The 1.1.1 session hook rejected a symlink at a file itself and
  `safe_stamp` used `O_NOFOLLOW`, but both only look at the LAST path component: with `memory/` (or `wiki/`, or
  `scripts/`) symlinked to another folder, the hook read STATE, HANDOFF, the daily log and the ledger from outside the
  project, stamped files there, and could execute a `wiki-lint.py` from there. Every path a hook reads, executes or
  writes now goes through `_talos_common.contained()`: it must resolve inside the agent folder with **no symlink at any
  step below the root** (and `..` is refused). Applied to `session-start.py` (all reads, stamps, the linter it runs, the
  index script and log), `agent-log.py` (append through `append_contained`) and `statusline.py`. 9 regression checks
  fail on the 1.1.1 hooks and pass now (symlinked memory/, a symlinked folder that points inside the project, stamp
  creation and truncation through a symlinked parent, a symlinked scripts/ and wiki/, agent-log, status line).
- **The shipped Claude jobs are restricted by tool list, not just told to behave.** README said "Nothing sends, posts or
  deletes on its own", but scheduled Chronos jobs ran with `--dangerously-skip-permissions`, so that was an instruction.
  Now the morning brief, wiki check, snapshot and state sweep register `"restricted": true` with an `allowed_tools`
  list, and Chronos 0.2.2 starts them with `--permission-mode=default`, that list, `--tools`, `--strict-mcp-config` and
  deny rules for secret paths: reads scoped to the agent folder, edits only in `memory/briefs/` and `wiki/` (brief only),
  no web tools, no MCP tool unless you add it by name, and **no shell except the exact commands each job runs**.
  Checked by running the real Claude Code CLI (2.1.287) with these flags against a scratch agent: unlisted commands,
  writes outside the allowed folders, `WebFetch`, `python3 -c`, `rm`, a redirect, `cat .env` and reads outside the
  agent folder were refused, and all four jobs completed with no refusals.
- **Safety guards fail closed when unattended.** `pre-tool-guard`, `append-only-guard`, `timeline-guard` and `check-vault`
  still fail open in a live session, but when `CHRONOS_RUN=1` (set by Chronos in every headless run; `TALOS_UNATTENDED=1`
  marks one by hand) an internal error, a helper that will not load, a missing `wiki-lint.py` or an unreadable vault terms
  file blocks the action and says why, and an `ask` becomes a `deny` (nobody to answer). The settings template wraps the
  four guard commands so a missing script, missing `python3` or a crash blocks an unattended run (exit 2) and never a live
  one. Reminder hooks (claim gate, channel debt, agent log, hands-free, status line, session start) stay fail-open.

### Review fixes (same release, second pass)

- **Saved permissions no longer widen a restricted job.** Claude Code merges `~/.claude/settings.json`, the agent's
  `settings.json` and `settings.local.json` on top of `--allowedTools`; a saved `Bash(curl:*)` ran in a restricted run. Chronos
  0.2.2 now starts restricted and event runs with `--setting-sources=` and passes the agent's hooks, `autoMemoryEnabled` and deny
  rules back via `--settings`. Verified with the real CLI (planted allow: unrestricted-by-settings run executed curl, restricted
  run refused it). `CLAUDE.md` is no longer auto-loaded in such a run.
- **The Chronos version is read from the runtime launchd runs** (the tick plist), not from the clone: a pinned 0.2.2 clone next
  to a launchd-run 0.2.1 used to pass. An undeterminable version now refuses restricted jobs too.
- **`harden`** switches `in_session` off on a job that had it, validates every result and writes nothing if any would be invalid.
- **A malformed `restricted`** (`"true"`, `1`) is invalid in Chronos (tick, Run now, run script) and in Talos (`list` shows
  INVALID, `enable` refuses); it is never read as unrestricted.
- **`weekly-snapshot.sh`** refuses a `.env` or `personal/` path that git quotes (spaces, non-ASCII, tabs), by using `-z`.
- Update instructions no longer say `git pull` for the (detached) Chronos clone.
- **Chronos deny list** adds `~/.config`, `~/.docker`, `~/.kube`, `~/.netrc`, `~/.npmrc` and other credential stores; folder-scoped
  reads, which Talos ships, remain the real boundary.
- **`timeline-guard.py`** refuses to execute `scripts/wiki-lint.py` through a symlinked folder (it is a guard failure: allow live,
  deny unattended).
- **A hung safety guard** no longer lets the action through: each guard arms a 20 s alarm (`TALOS_GUARD_TIMEOUT_S`) that denies when
  unattended and allows in a live session.
- **A restricted run in which every tool call was refused** (or whose usage record could not be written) is a failure and notifies,
  instead of being marked done; refusals are appended to the report. (Chronos.)

### Review fixes (round 2)

- **Hook files are write-protected in restricted runs** (Chronos denies `Edit` on `.claude/`, `.git/`, `.mcp.json`, `hooks/`): a hook
  can answer "allow", so a job with broad Edit could otherwise have planted an approval. README now states exactly what is passed
  back through `--settings` (hooks, `autoMemoryEnabled`, merged denies, the user's `apiKeyHelper`; never an allow).
- Denies are merged from the user, project and local settings files. Tested live: a restricted job with broad Edit wrote a normal file
  and was refused `hooks/` and `.claude/`.
- MCP: a claude.ai connector tool named by `allow` loaded and ran in a restricted run (one live check). Plugin MCP servers and a project
  `.mcp.json` that needs approval do not load (documented; fail-closed).
- The guard alarm exits 2 when unattended even if its deny cannot be written (closed stdout).
- `weekly-snapshot.sh`: the `.env.example` exemption no longer lets `memory/personal/x.env.example` through; an existing-but-empty
  `memory/`, `wiki/` or `.learnings/` no longer breaks the snapshot (only folders git reports changes in are staged).
- Docs: the version gate runs only at register/enable/access/harden; re-run `harden` after changing Chronos.
- Pin: Chronos `ac21e92` (adds the above).

### Added

- **`scripts/weekly-snapshot.sh`** is now the whole snapshot job: named paths only, one local commit of `memory`, `wiki`
  and `.learnings` (only those paths, so anything else staged is left alone), refuses a `.env` or `personal/` among the
  changes before staging, refuses when the git repository is a parent folder, never inits, pushes or touches history.
  Also fixes the old job failing when `.learnings` did not exist.
- **`talos-jobs.py`:** `access ID --restricted|--full` (the documented opt-out and the way back), `allow ID TOOL...` (exact
  MCP tools only, refuses write-looking names without `--allow-write-tools`, adds `ToolSearch`), `harden` (upgrade jobs
  registered by 1.1.1: sets the restriction, replaces an untouched 1.1.1 prompt/guard, keeps an edited one and says so),
  `register --full-access`, and `list` now shows RESTRICTED / FULL ACCESS. `install.sh --full-access-jobs`. Registering or
  enabling a restricted job on a Chronos older than 0.2.2 is refused (it would ignore the restriction).
- `validate` now holds the shipped jobs to the policy: restricted, scoped read tools, no bare `Bash`, no web or MCP tools,
  exact script rules, and every command in a prompt is covered by a rule.
- `upgrade.sh` flags a `.claude/settings.json` whose guard commands still have the pre-1.1.2 wrapper. UPGRADE.md has a
  1.1.1 to 1.1.2 section.

### Changed

- **Jobs' prompts** run scripts by full path and no longer `cd`; the job's final message is the report (Chronos writes the
  report file and done-marker for a restricted run). The brief reaches mail, calendar and chat only through MCP tools you add
  with `talos-jobs.py allow`; with none it writes a wiki-only brief and says so.
- **Chronos pin: 0.2.2** (adds `"restricted": true`; backward compatible with 0.2.1 jobs).
- **Wording.** The claim gate is described as an evidence-hygiene reminder that flags unsupported-looking claims on the next
  turn, not a truth checker. README no longer implies Claude Code has no memory: it has `CLAUDE.md` and an auto memory, which
  Talos turns off in the agent folder so there is one memory, and Talos adds what the built-in one does not.
- README: "Scheduled jobs run with permissions skipped" is replaced by "Scheduled jobs are restricted by default", with an
  enforced / only-instructed table.

### Known gaps

- The jobs' `guard.md` rules and the brief's filing bar are prompts, not enforcement. Inside its allowed folders the brief
  can still write a wrong note, and a job can put anything it read into its report, which is delivered to your phone.
- Reads are scoped to the agent folder, but the deny list for secrets is best-effort. A path with a space in the agent folder
  is untested for the exact-command rules (it fails closed).
- A restricted run's guarantee is Claude Code's permission system working as documented; rule syntax has changed between
  versions. The test suites never start `claude`; the real-CLI check above is manual.

## 1.1.1-cli - 2026-10-05

Re-cut for the public launch: one clean history, the timeline guard, and a Chronos pin that exists on GitHub.

### Added

- **`hooks/timeline-guard.py` (PreToolUse on Write, Edit, MultiEdit).** Refuses a wiki write that puts a malformed entry
  below a note's append-only separator, with the offending line, the reason and the one-line format in the refusal.
  It imports the lint's own rules (`wiki-lint.py` gained `timeline_findings` and `new_timeline_violations`; the lint's
  output is unchanged) and judges only NEW lines, so old violations never block unrelated edits. Fails open; kill
  switch `timeline-guard.off`. `scripts/test-timeline-guard.sh` (57 checks, also run by `test-hooks.sh`). The lint no
  longer warns that a `<slug>-timeline-archive` note is over 40 entries. The entry format with correct and incorrect
  examples is now in `wiki/README.md`, `SEED-WIKI.md` and the transcript-ingest skill.

### Changed

- **Chronos pin: `bc44d31`** (Chronos 0.2.1, republished as a fresh public repository). The earlier pin
  pointed at a commit that no longer exists on GitHub, so a fresh install's pinned clone failed. Same Chronos
  version, same code; only the commit id changed. The pin is `CHRONOS_PINNED_REF` at the top of `install.sh`.

### Fixed

- **`scripts/claude-md-lint.sh` no longer fails the shipped placeholder `CLAUDE.md`.** The placeholder
  ("# Setup is not finished.") carries a red-circle line with no `[R-nn]` key, so running the lint in a fresh
  checkout failed. The lint now says it is the setup placeholder and exits 0 (`verify-install.sh` already skipped
  it); a self-test covers it. Its `--help` also stopped printing a few lines of the script body.
- **`scripts/self-test.sh` no longer fails inside an installed agent folder** (the README FAQ, UPGRADE.md and
  `upgrade.sh`'s own gate all run it there). Two checks only make sense in the kit clone: the `docs/` screenshot
  (`docs/` is deliberately not copied into an agent folder) and the privacy scan (which would read the user's own
  notes and the absolute paths the installer writes into `.claude/settings.json`). Both now run in the clone only.
- `scripts/test-install.sh` no longer fails under the stock macOS Python 3.9: the python3.14 discovery check
  wraps a real Python 3.10+ if the machine has one and skips with a message if not.

## 1.1.0-cli - 2026-10-01

The whole agent setup modelled on a long-running reference agent: a hot-file config with a ledger and a lint, memory search, enforcement hooks,
a status line, and a two-way Telegram channel. Everything new that has a dependency is **opt-in**.

### Fixed

- **`claude mcp list` (HTTP 409 trap) is gone from the docs.** Its health check starts every MCP server, including
  the Telegram plugin's, which is a second poller and breaks the live channel. The docs say `/mcp` inside a
  session, and a self-test fails on the bare command.
- The pre-tool guard no longer refuses BOOTSTRAP's own `cp .env.example .env`.
- `install.sh --agent-dir` with a nonexistent parent folder is an error, not the filesystem root.
- `uninstall.sh` clears Chronos's `notify` when it pointed into the deleted `~/.config/talos`, and finds the
  agent folder from what the installer recorded.
- **Hooks fail open.** Every hook command exits 0 if its script file is gone (`python3 <missing>` exits 2, which
  blocks every prompt or every Bash call). `upgrade.sh` now diffs every `hooks/*` command, not two hard-coded
  names, and flags a registration whose script no longer exists as `STALE`. `UPGRADE.md` says to remove the
  registration before deleting the file, and drops a false sentence about the old behaviour.
- A Chronos already configured with a different workspace is warned about (scheduled runs would not load this
  agent's config or guard); `--set-chronos-workspace` repoints it; `verify-install.sh` notes a mismatch.
- `.upgradeignore`: an unanchored `memory/` swallowed `scripts/memory/`; protective patterns may now be anchored
  with a leading slash, and `talos-*` skills and agents are code.
- Doc contradictions: BOOTSTRAP vs START-HERE pointers and step numbers, the `cp -n` wording, the
  `.talos-version` fields, test counts, the Chronos path in MORNING-BRIEF, employer-flavoured framing in SEED-WIKI.
- Tests set `PYTHONDONTWRITEBYTECODE` and no longer copy `scripts/fixtures/` into agent folders.

### Added

- **The hot-file config.** `templates/CLAUDE.md.tmpl` is rewritten as one trigger line per rule, keyed `[R-nn]`,
  about 2,200 words; `templates/rules-ledger.md.tmpl` holds the reason for each key; `scripts/claude-md-lint.sh`
  enforces a word cap, keyed red lines and a ledger entry per key, and lists expired observations. The promotion
  pipeline is now: strikes 1-2 stay in `.learnings/`; strike 3 is one trigger line + a ledger entry + a
  graduation-log row, after a yes. `session-start` warns when `memory/STATE.md` passes 30,000 characters.
- **Memory search (opt-in).** `scripts/recall.py` (stdlib, hybrid, `--expand`, `--batch`, `--json`, honest status
  line and zero-result diagnosis) and `scripts/memory/` (sqlite-vec + fastembed, apsw, a pinned model cache, an
  incremental indexer with a lock and a memory guard). `./install.sh --with-memory-search`,
  `scripts/memory/setup.sh`, `uninstall.sh --remove-memory-search`, a `talos-memory-index` Chronos job, a
  detached refresh at session start, and the `talos-memory-recall` skill.
- **Enforcement hooks.** `claim-gate.py`, `append-only-guard.py`, `timeline-guard.py`, `agent-log.py`, `channel-debt.py`, and
  `statusline.py` (no jq), with per-agent state outside the agent folder and kill switches (including Chronos's
  Control Room folder).
- **Telegram, two ways.** `setup/telegram.md`, `scripts/talos-chat.sh`, an opt-in reply mirror, and
  `notify/telegram.sh` with the token off argv, `--file`, and a word-cap warning.
- **Optional extras.** `./install.sh --with-vault DIR` (a private vault, validated before anything is written) and
  `hooks/check-vault.py` (asks before a term from the user's own `_guard-terms.txt` is written outside the vault);
  `--global-pointer` (one marked block in `~/.claude/CLAUDE.md`, removed exactly by uninstall); the
  `talos-state-sweep` job and `scripts/state-sweep.py`; `scripts/tts.sh` (macOS `say`, or Kokoro with `--with-voice`),
  `scripts/stt.sh` (whisper.cpp) and `scripts/voice/setup.sh`; `scripts/md2html.py` (a self-contained, escaped,
  light/dark page with an optional audio player); `scripts/yt-fetch.py`; `hooks/hands-free.py`; the
  `talos-meeting-prep`, `talos-transcript-ingest` and `talos-agora` skills and the `qa-gate` agent.
- Tests: `test-hooks.sh`, `test-recall.sh`, `test-notify.sh`, `test-privacy.sh`, `test-extras.sh`.

### Changed

- **Chronos pin: 0.2.1.** Jobs may carry a `model` (the lint and snapshot jobs pin `sonnet`;
  shipped jobs never pin Haiku). Docs cover triggers, the usage meter and the Control Room.
- **`talos-memory-index` is a plain command job**, not a Claude run: it runs `scripts/memory/refresh-index.sh`
  directly, so the daily index refresh spends no plan usage. It needs Chronos 0.2.1; `talos-jobs.py register`
  skips it with a message on an older Chronos. `talos-jobs.py validate` understands command jobs.
- **Quieter installer.** Chronos's own installer output is one labelled line (`chronos: ...`) instead of a
  mid-run block with "created an empty jobs.json". With `--no-load` the installer prints how to start the
  scheduler and the web UI by hand (it used to print a UI address that nothing served).
- **Python 3.10+ for memory search**: the README, `setup/memory-search.md` and the installer's error say the one
  command to run (`brew install uv`, or the official uv installer; Homebrew `python@3.12` as the alternative).
- **Protected folders**: with `--allow-protected-folder` (or `--no-chronos`) the installer now WARNS that every
  Claude Code auto-update triggers a macOS "would like to access files in your Desktop folder" prompt that
  silently blocks background runs; the README says to keep the agent in a folder like `~/agent`.
- `uninstall.sh` no longer says the agent folder "was not touched" when it removed the Chronos hook line from
  `.claude/settings.json`; it names that one edit.
- README: a Chronos dashboard screenshot on the first screen (`docs/`, not copied into agent folders) and a
  "What it looks like day to day" section with a synthetic morning brief.
- The README no longer says "no pip": the core is stdlib-only and every dependency is an opt-in flag.

## 1.0.0-cli - 2026-10-01

First public release: Talos ported from the Claude desktop app to the Claude Code command line, and bundled
with [Chronos](https://github.com/treynortetik-creator/chronos).

### Changed (desktop app to CLI)

- **Install:** `install.sh` / `uninstall.sh` replace the double-click-a-zip, open-in-the-app flow. The installer
  copies the kit into an agent folder (never runs the agent from the clone), writes `.claude/settings.json` and a
  `.talos-version` stamp, and refuses non-empty, cloud-synced and (with Chronos on) macOS-protected folders.
- **Scheduling:** the desktop scheduled-tasks feature and its "leave a note, run it in the live session" job
  mailbox are gone (`hooks/job-inbox.py`, `.agent-state/`, the in-session poller, `scripts/test-scheduled-task.sh`).
  Scheduled work is now **Chronos jobs**: `jobs/jobs.json` plus a `prompt.md` and a locked `guard.md` per job,
  in Chronos's format. Three jobs ship, all disabled: morning brief, weekly wiki check, weekly snapshot.
- **Headless discipline:** every job runs its steps in the foreground (a `claude -p` run kills background work
  when it exits), and every shipped `guard.md` says so. The test suite fails if one stops.
- **The morning brief** no longer splits into a scheduled task that drops a note and a sub-agent that writes the
  brief in a live session. The job does the work itself and delivers the report through a pluggable `notify`
  command (Telegram Bot API over `curl`, or a macOS banner).
- **Session hook:** `CHRONOS_RUN=1` (set by Chronos in headless runs) suppresses the wiki-lint, ledger and
  commit nudges. Each one stamps itself as "asked", so a headless run that saw one would have used up the
  weekly reminder with nobody there to answer. Regression test added.
- **Connectors:** desktop-app connector instructions replaced by `/mcp` inside a session. The kit still
  installs none.
- **Docs rewritten for the CLI:** README, START-HERE, BOOTSTRAP, MORNING-BRIEF, `setup/scheduling.md`, UNINSTALL,
  UPGRADE (with a section for installs from the desktop-app era).

### Added

- `scripts/talos-jobs.py` (register / unregister / list / enable / disable / validate jobs, add or remove the
  Chronos SessionStart hook), `scripts/test-jobs.sh`, `scripts/test-install.sh` (fake HOME, launchctl tripwire,
  stub and optional real Chronos), `notify/` wrappers, a "Scheduled runs" section in the config template.
- A "Security model" section in the README, including an honest statement that the prompt-injection
  follow-rate test is incomplete.

### Kept

The memory and wiki structure, setup interview, seed and deep dive, continuity and pre-tool hooks, wiki linter,
quote checker, upgrade and uninstall procedures, and the self-test suite (updated for the CLI).

### Removed

Everything specific to the internal distribution of the earlier builds: release tooling, review and build logs,
organisation-specific framing and examples.
