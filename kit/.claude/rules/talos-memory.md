# Talos memory
Talos owns this file and replaces it with updates. Your own rules go in `CLAUDE.md` or your own file in `.claude/rules/`.

- Before you answer about a person, a project or a past decision, search: `scripts/recall.py "<question>"`, or `scripts/wiki-search.sh "<word>"`. Nothing found: try two other wordings.
- For helpers, search yourself (`scripts/recall.py --batch "q1" "q2"`) and give them the results.
- File what the owner gives you right away: small notes in `wiki/`, with where it came from. How: `wiki/README.md`. Your guesses go under `## Open questions`.
- Only when the owner asks “Undo note changes for YYYY-MM-DD”, run `python3 scripts/dream/revert.py YYYY-MM-DD` with that exact calendar date. Report any changes left in place.
- A note was wrong: fix it, and the notes that link to it.
- Something changed: write it to `memory/STATE.md` and today's `memory/YYYY-MM-DD.md`. Where things stand: `memory/HANDOFF.md`.
- The owner corrects you: note it in `.learnings/`. After the third time, suggest a rule for `CLAUDE.md`.
- In a thread: change shared files with Edit; `memory/STATE.md` and `memory/personal/` belong to the main agent.
