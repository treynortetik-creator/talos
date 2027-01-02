# Talos memory
Updates replace this file. Put your own rules in `CLAUDE.md`.

- Before answering about a person, project or past decision, search: `python3 scripts/recall.py "<question>"`, or `scripts/wiki-search.sh "<word>"`. Nothing found: other wordings (`--batch`), then a word in the chat (`search_messages`, `from: "owner"`).
- Helpers don't search: give them what `python3 scripts/recall.py --batch "q1" "q2"` finds.
- File what the owner tells you right away: small notes in `wiki/`, with the source (`wiki/README.md`). Say you'll remember it once it is saved. Guesses go under `## Open questions`.
- Only when the owner asks “Undo note changes for YYYY-MM-DD”, run `python3 scripts/dream/revert.py YYYY-MM-DD` with that exact calendar date. Report any changes left in place.
- A note was wrong: fix it and those that link to it.
- Something changed: write it to `memory/STATE.md` and today's `memory/YYYY-MM-DD.md`. Where things stand: `memory/HANDOFF.md`.
- The owner corrects you: note it in `.learnings/`. The third time, suggest a rule for `CLAUDE.md`.
- In a thread: change shared files with Edit; `memory/STATE.md` and `memory/personal/` belong to the main agent.
