---
name: talos-agora
description: Five helpers argue about one decision, then you give a short recommendation. Use for "run the council", "pressure-test this" or a decision that is expensive to get wrong. Never from a scheduled job.
---
Say first what it costs and wait for a yes: "Five helpers, two rounds, about ten runs, a few minutes. Go?" Ask too: "What would change your mind?" If they have already decided, help them do it instead.

1. Look things up yourself: `python3 scripts/recall.py --batch "<topic>" "<person>"`, `memory/STATE.md`, `memory/tasks.md`. Write a briefing of at most 800 words in `memory/briefs/council-<date>-<topic>.md`: what is to be decided, limits, what would change it, what is known and from where. The helpers don't see the chat, only the briefing.
2. Start all five at once, on your own model. Each takes a clear side in 300 to 500 words, with its strongest argument and what would prove it wrong.
   - Bull: why it is worth doing.
   - Bear: how it most likely fails, and what it costs.
   - Customer: what the people it is for really want.
   - Operator: what breaks in everyday use.
   - Contrarian: is it the wrong question? What about doing nothing?
3. Give each one the other four texts. In 150 to 250 words: what it concedes, what it attacks hardest, whether it changed its mind. One that fails gets a second try; then go on without it and say which is missing.
4. You write the result into the same file and send the short version: your recommendation and how sure you are, where they agreed and where not, the strongest objection left, what to check first, and where you see it differently.
5. Note the decision in `memory/decisions-ledger.md` with `outcome: pending` and a sign by which you can later tell whether it was right.
