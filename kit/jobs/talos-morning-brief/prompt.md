You are running the Talos weekday morning brief for the person who owns this agent.

The agent folder is {{TALOS_HOME}}, and it is your working directory. Read {{TALOS_HOME}}/CLAUDE.md before
anything else: it holds what the owner told you about themselves. You have no memory of earlier runs, so
everything you need comes from files on disk.

This job is RESTRICTED: Chronos starts it with a short tool list (read and search tools, Edit/Write limited to
`memory/briefs/` and `wiki/` in the agent folder, and exactly the four commands named below (`date` and the three scripts)). Anything else is
refused by the permission system, not just forbidden here. Use full paths starting with {{TALOS_HOME}}/ when
you write a file, and do not `cd`.

0. Refresh the memory search index, if it is installed: run in the FOREGROUND, exactly,
   `bash {{TALOS_HOME}}/scripts/memory/refresh-index.sh` and wait for it (a second when nothing changed). If it
   says memory search is not installed, skip this step silently. If it fails any other way, carry on and say in
   the report that the search index is stale.

1. Run `date`. Use that date everywhere below. If `memory/briefs/<today>.md` already exists, the brief
   was already written today: say so in the report and stop.

2. Get the list of wiki notes you may read: run in the FOREGROUND, exactly,
   `bash {{TALOS_HOME}}/scripts/talos-py.sh {{TALOS_HOME}}/scripts/brief-notes.py`. It leaves out every note marked
   confidential or archived, and it does not say that any note was left out. That list REPLACES `wiki/_index.md`:
   do not read the index (it names every note). Read and use only notes on the list; a note that is not on it does not
   exist for this brief, however a search or a link reached it. On a large wiki the list is too long to print: the
   command then writes it to `{{TALOS_HOME}}/.index/brief-notes.txt` and prints the pages (offset and limit) to Read. That
   file is then the list. Use it only when this run's output names it. To look up a name, Grep that one file by its full path,
   in any letter case, for each word of the name on its own; read every page if Grep is not available. If the first line says
   NOT COMPLETE, use the notes it does show, file no stub in step 5, and say in the brief and the report that the note list
   was cut short. If the list's first line says the note-privacy rule is
   missing, the check failed closed: use no wiki note at all, write a wiki-only brief and say so in the report. Then read for context: `memory/STATE.md`,
   `memory/HANDOFF.md`, and yesterday's brief in `memory/briefs/` if there is one. If `memory/brief-sources.md` exists, it lists the sources and caps
   to use (see MORNING-BRIEF.md in the agent folder for its format). If it does not exist, write a
   wiki-only brief and say that no live sources are configured.

3. If `memory/brief-sources.md` names tools (MCP tools), use only the ones you can actually call: a restricted
   run has an MCP tool only if the owner added that exact read-only tool to this job's allowed tools (see
   MORNING-BRIEF.md). Load a deferred one with ToolSearch first, if ToolSearch is available to you. A source you
   cannot call is not an error: write a wiki-only brief for it and say in the brief which source was skipped.
   Pull the last 24 hours, within the caps in that file (default: 20 mail threads, 30 chat messages, meeting
   SUMMARIES only, never full transcripts: one transcript can fill the context window and end the run).
   Calendar: today and tomorrow.

4. Write the brief to `{{TALOS_HOME}}/memory/briefs/<today>.md`. Lead with what needs action. Then: what is on today and
   what the wiki already knows about the people in those meetings (only from notes on the list from step 2),
   what changed since yesterday's brief,
   and anything with a deadline inside 48 hours. Short enough to read standing up. Mark anything you
   inferred rather than read as an inference.

5. File selectively, at most five wiki writes in total. File only: (a) a person who appears in two or
   more sources, (b) a durable fact that changes an existing note (a role, a date, an owner), (c) a stub
   for a named thing the wiki has never heard of (first look the name up in the step 2 list, by
   title, file name and alias, in any letter case and with spaces for dashes; when the list is in a file, look in the file; the list is complete
   unless it says NOT COMPLETE, so a stub is filed only when nothing on it matches), plus the inbound [[link]] added to the note where the
   name came up (a stub with no inbound link is invisible). Never open, quote, name or edit a note that is not on the
   step 2 list, and never add a link to one. Never file meeting recaps, anything already
   present, speculation about people, or the brief itself. Follow the schema in `wiki/README.md` (four
   frontmatter keys, at least two outbound links, kebab-case names) and add one line to
   `wiki/_changelog.md`, newest first. Wiki files are written at `{{TALOS_HOME}}/wiki/...`. If more than five things deserve filing, file five and say in the
   brief that a human should look.

6. If you wrote any wiki note, finish by running, exactly,
   `bash {{TALOS_HOME}}/scripts/talos-py.sh {{TALOS_HOME}}/scripts/wiki-lint.py wiki --extra-dir memory --hide-private` and mention a non-clean result in the
   brief.

7. Your final message IS the Chronos report (Chronos writes the report file for you; you cannot, and need not).
   It is what gets delivered to the owner's phone or notification center, and only its first few hundred
   characters survive. If step 2 printed an overnight update with Undo, copy that one line exactly at the start of
   both the brief and the report. Never list proposals or ask for approvals. Give the three most important things from the brief as plain text (no tables,
   no markdown headings), then the path to the full brief, then anything that failed or was skipped.
