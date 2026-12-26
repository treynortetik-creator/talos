# HOMEWORK — two weeks to something that actually earns its keep

Setup gave you an agent. This makes it useful. About 20 minutes a day.

The goal at the end: **one real recurring piece of your job, running through your
agent, with a written playbook, used in production at least once.**

---

## Week 1 — feed it

**Day 1 · Finish the interview.** Say "go on" to your agent. It goes on after the five questions from
setup and never asks again what you already answered. Your people, and how you work and want your
answers, matter most: your agent has nothing about them yet.

**Day 2 · The continuity test.** Ask `Where did we leave off?` at the start, and
`Update the handoff before I go` at the end. Do this every day this week until it
is automatic. It is the habit the whole system rests on.

**Day 3 · Ten notes.** Ask it to write notes on ten things you already know — the
people you work with, your live projects, the systems you touch. Check that each
one links to at least two others.

> ⚠️ **If you ran the connector seed (`SEED-WIKI.md`) at setup, do this differently.**
> Those notes already exist and writing them again creates duplicates, which the wiki
> rules call worse than nothing. Instead: **open the seeded notes and correct them.**
> Answer the `## Open questions` at the bottom of each one — those are the agent's
> guesses, and each answer you give turns a guess into a fact. That is a better use of
> the day, and it is the only way the inferred material ever gets verified.

**Day 3b · Feed it something real.** Take an actual artifact from your week — a
meeting transcript, a long email thread, a doc someone sent you — and paste it or
point the agent at the file. It should file what matters into the wiki **without
being asked to**, tell you which notes it created or updated, and tell you what it
deliberately skipped. If it summarizes the thing back at you and files nothing,
that is the bug: say so, and check the correction lands in `.learnings/`.

**Day 4 · Prep for something real.** Not a quiz — a real stake. Before your next
actual meeting, ask it to prep you from the wiki: who is in the room, what is open
with them, what changed recently. Watch whether it hops between notes, cites which
ones, and tells you plainly what it does not know. Then go to the meeting.

Afterwards, tell it everything the prep missed or got wrong, and watch the
corrections get filed.

**Day 5 · Correct it on purpose.** Find something it does in a way you dislike.
Tell it. Then check `.learnings/LEARNINGS.md` and confirm it wrote the entry with
a strike count. **If it did not, that is the bug to fix this week.**

**The habit to start now and keep forever: audit it on purpose.**

Once a week, ask it two things you already know the answer to — one about your
world, one about its own files ("what does the note on X say about Y"). Check the
answer against the truth. Every miss goes into `.learnings/` before you move on.

---

## Week 2 — make it work

**Day 6-7 · Pick the workflow.** Use the candidate you found when you said "go on", or pick
the thing you do most often that is rules rather than judgment.

**Day 8-9 · Write the playbook.** In `wiki/playbooks/`. Steps in order, and for
each step, **what good looks like.**

> That last part is the single most important idea in this kit. A person doing a
> task checks their own work against standards they carry in their head. A model
> will not, unless you write them down. "Draft the summary" produces slop.
> "Draft the summary — 3 bullets max, no adjectives, must name the decision and
> the owner" produces something usable. The quality bar is not implied. Write it.

Model it on `wiki/examples/weekly-status-rollup.md`.

**Day 10 · Run it.** For real, on real work. Note where it went wrong.

**Day 11 · Fix the playbook.** Every failure is a missing "what good looks like."

**Day 12 · Run it again.** It should be noticeably better. If not, the step that
failed is still underspecified.

**Day 13 · Lint it.** `python3 scripts/wiki-lint.py wiki`. Fix what it finds. Now
delete `wiki/examples/` — you have your own.

**Day 13b · Make it promote something.** Ask: *"Read `.learnings/` and propose
anything at 3 or more strikes for promotion into CLAUDE.md."* Approve or reject each
proposal, and check that what you approved lands as three things: one line in `CLAUDE.md`
ending in its `[R-nn]` key, an entry under that key in `memory/rules-ledger.md` (the story, and the
strike count), and a row in `.learnings/GRADUATION_LOG.md`. Re-run this every couple of weeks.

> **Insist on the shape of the rule.** A promoted rule is ONE line that starts with when
> it fires: *"Before any date reference: run `date`."* Not a paragraph about the time it
> went wrong. The story goes in `memory/rules-ledger.md` under the same key. `bash scripts/claude-md-lint.sh`
> is the ceiling.

**Day 14 · Grade yourself.**

| | How to check |
|---|---|
| 20+ real notes | `wiki-lint.py` prints the count. **If you ran the seed, this was true on day zero — measure instead whether the open questions have been answered down to near zero.** |
| It files things without being told | hand it a transcript cold and watch |
| Every note has ≥2 links | lint reports thin notes |
| It knows where you left off | ask it, cold, tomorrow morning |
| A correction from week 1 still holds | try to make the same mistake happen |
| At least one rule promoted from `.learnings/` | `GRADUATION_LOG.md` is not empty |
| One playbook, run twice, improved | you know |

---

## After that

- **Automate the trigger.** `setup/scheduling.md` (Chronos runs it headless on a schedule).
- **Log a judgment call.** Next time it gives you a real recommendation, put it in
  `memory/decisions-ledger.md` with `outcome: pending` and, in advance, what would
  prove it wrong. Grade it in two weeks. This is how you find out whether to trust it.
- **Add a second workflow.** Only after the first one has run four or five times.

## The failure mode to avoid

Building capability you never use. Skills, sub-agents, integrations — all of it is
amplifier, and amplifying zero gives zero. **One workflow that runs every week beats
nine that ran once.** If you find yourself installing things instead of using it,
stop and go run the playbook.
