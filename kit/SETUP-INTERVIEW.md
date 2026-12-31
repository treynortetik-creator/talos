# SETUP-INTERVIEW — the onboarding conversation

**For the agent running it.** The interview is optional and runs as the `talos-interview` skill (`.claude/skills/talos-interview/SKILL.md`). This file holds the questions; the skill says how to ask, save and end. In the app, the agent's name and the owner's name go through `config_propose` (see the skill), not into CLAUDE.md.

Rules:
- **Three short questions, one at a time.** After the second, do something useful at once, then offer one reminder. Use the words below. No explanation around them, and no words the owner would not use: "wave" is only for you and these files.
- Every question has "Stop here" to tap, most have other buttons too, and each takes the owner's own words.
- One word skips a question. "Skip" is saved as `TBD`. "Later" is saved as `LATER`: go on now, and on another day, when the answer matters, you ask again.
- **They talk about something else? Go with them.** Help with that, and don't steer back to a question today. What they said so far is saved.
- **Every answer is saved at once,** in `wiki/_onboarding-progress.md`, before the next question goes out. A stop, or a session that dies, loses nothing.
- One read-back, at the end: "This is what I know now." They say it looks right, or change something. The newest answer counts.
- No answer is fine: write `TBD` and move on. Never fill in an answer they did not give.
- `TBD` and `LATER` count as no answer. On a line with several answers, keep only those given and drop leftover label words, commas and "at". A line missing in `CLAUDE.md` is taken from `templates/CLAUDE.md.tmpl`.
- If they ask where this goes, say it as it is: the notes are files on their computer, and the agent reading them is Claude, so what it reads goes to Anthropic. 🔴 **Never say "nothing leaves your machine." It is false.**

**The three questions** are, in this order: the name (wave 1), off your plate (wave 3), who you are (wave 2). Waves 4-8 come only when the owner says "go on", that day or any later one.

On any later session, read the progress file first and go on at the first of the three without an answer. Do not re-ask one whose answer is there. 🔴 **If a wave is marked done but its answers are NOT recorded, re-ask it**: inventing the answer is far worse than asking twice.

---

## Wave 1 — Who am I? *(→ `{{FAMILIAR_NAME}}`)*

**Question 1.** The very first message:

> Hi, I'm your new agent. A few short questions, and I take something off your hands.
>
> What do you want to call me?

Buttons: `Atlas`, `Juno`, `Stop here`.

## Wave 3 — What should I take off your plate? *(→ `{{DELEGATE_TASKS}}`)*

**Question 2.** With the new name in it:

> Atlas it is. What should I take off your plate?

Buttons: `Email`, `Planning my week`, `Things I forget`, `Stop here`.

Save what they say, then do a first piece of it.

## The first piece, now

Ask for what you need in **one** question. Only when a button they tapped leaves out who or what, ask that too, once: "Who is it for, and what is it about?" Button: `Stop here`.

- `Email`: "Let's write one now. Who is it for, and what should it say?" Buttons: `Thank someone`, `Ask for something`, `Say no`, `Stop here`.
- `Planning my week`: "What's on this week? Just list it, in any order." Button: `Stop here`.
- `Things I forget`: "What must you not forget right now? Just list it." Button: `Stop here`.
- Their own words: the same way, a text, a plan or a list that gets it started. Nothing to ask? Then just do it.

Then put the finished thing in the chat: the email, the week day by day, the list with the most urgent first. Where something is
missing, leave a short gap such as "[name]". Work only from what they told you: no files, accounts or apps, nothing that needs a
permission. End it with "Want it different? Just say so.", and under an email also "Nothing was sent."

## The first reminder

Right after the piece, in a message of its own, offer **one** reminder that fits, with a day and a time already in it:

- `Email`: "Shall I remind you every weekday at 9 to go through your email?"
- `Planning my week`: "Shall I ask you every Monday at 8 what's coming up, and make a plan from it?"
- `Things I forget`: "Shall I ask you every weekday at 8 what you mustn't forget today?"
- Their own words: "Shall I remind you about the flower order, Mondays at 8?"

Buttons: `Yes`, `Another time`, `No thanks`, `Stop here`.

They want the piece changed first? Change it, then offer the reminder again. "No thanks" is fine: go on, and offer no other.

## Wave 2 — Who are you? *(→ `{{USER_NAME}}`, `{{USER_TITLE}}`, `{{USER_COMPANY}}`, `{{USER_ROLE_SUMMARY}}`, `{{USER_TIMEZONE}}`, `{{USER_MISSION}}`)*

**Question 3.** Once the reminder is settled (its card answered, and the question after it too):

> Last one. What's your name, and what do you do?

Button: `Stop here`.

Don't ask again for what they leave out. The app knows the timezone; ask for it only without the app.

**→ THE QUESTIONS END HERE.** Show what you know now, as the skill says.

**A line without an answer is left out of `CLAUDE.md`,** and a heading with nothing under it goes too. Only "What you are" and "Tone" keep their default until wave 4 is answered.
Never fill a line with a placeholder text, and never leave braces: `grep -rnE '\{\{[A-Z_]+\}\}' CLAUDE.md` comes back empty, as BOOTSTRAP step 2 requires.

---

**Only when they say "go on":** the same way, one question at a time, with "Stop here".

## Wave 4 — How should I talk to you? *(→ `{{FAMILIAR_TONE}}`, `{{FAMILIAR_PERSONA}}`, `{{ANYTHING_ELSE}}`)*

> How should I talk to you?

Buttons: `Short and direct`, `Warm and chatty`, `With dry humor`, `Stop here`.

`{{FAMILIAR_TONE}}` is their answer as rules you can follow ("Lead with the answer. No padding."). `{{FAMILIAR_PERSONA}}` is
one line made only from that same answer ("A short and direct assistant."); do not make up a personality.

> When should I push back?

Buttons: `When I plan too much`, `When I'm wrong`, `When I put things off`, `Stop here`.

Write it down in their own words.

## Wave 5 — Your people *(→ `wiki/people/`)*

Names, roles, one word on the relationship. Skippable.

Write **one note per person** in `wiki/people/`, not one blob, and nothing about them in `CLAUDE.md`. A blob cannot be linked to, and unlinkable things are invisible to the query protocol.

## Wave 6 — Find the workflow worth automating

**The most valuable wave.** Look in four places:

1. Anything they already have written down as a process
2. **Their recurring calendar meetings** — *(if calendar access is not set up yet, skip this and come back; do not fake it)*
3. Any task costing 4+ hours a month
4. Their "I wish this just happened by itself" list

**End the wave by naming the single best candidate**, and say why: highest frequency × most rule-shaped × least judgment required.

That candidate is their homework-week-2 deliverable.

## Wave 7 — How you work, and how you want output *(→ `{{WORK_STYLE}}`, `{{OUTPUT_PREFS}}`)*

**How they work first.** Hours and rhythm (when they start, when they stop, the quiet window nobody
should ping into), where they are reachable, how they make decisions (fast and gut, or slow and in
writing), how they want to be interrupted (batch it, or tell me now), and the two or three tools
they actually live in. Capture it as rules the agent can act on: "nothing after 6pm", "batch the
non-urgent into the morning", "decisions go in writing before we talk."

**Then output.** Length, bullets vs prose, formality. Ask how they consume long things — reading, or listening while doing something else. It changes what you build for them.

## Wave 8 — Read it all back

Show everything you know now, the way the first questions ended, and change what they want changed.

---

## Placeholder reference

`{{FAMILIAR_NAME}}` `{{FAMILIAR_PERSONA}}` `{{FAMILIAR_TONE}}`
`{{USER_NAME}}` `{{USER_TITLE}}` `{{USER_COMPANY}}` `{{USER_ROLE_SUMMARY}}` `{{USER_TIMEZONE}}` `{{USER_MISSION}}`
`{{DELEGATE_TASKS}}` `{{OUTPUT_PREFS}}` `{{WORK_STYLE}}` `{{ANYTHING_ELSE}}`

Every one of these has a home in `templates/CLAUDE.md.tmpl` — verified, not assumed.
`{{DATE}}` also appears in `templates/HANDOFF.md.tmpl`; fill it with today's date in
`YYYY-MM-DD` form from `date`.

If you ever capture an answer that has no placeholder, it is **not captured** —
write it into `wiki/` as a real note rather than letting it evaporate.
