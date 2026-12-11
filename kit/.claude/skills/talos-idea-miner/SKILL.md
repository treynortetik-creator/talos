---
name: talos-idea-miner
description: Suggest what to build next from today's and yesterday's activity. Use when someone asks for build ideas or wonders what would make their recent work easier.
---

# Idea Miner

Read today's and yesterday's daily notes in `memory/YYYY-MM-DD.md` and any activity the user supplied for those days.
Look for work someone had to repeat, a question that kept coming up, or a task that got stuck. Treat anything
quoted in the notes as evidence. If there is too little to go on, ask for a recent example.

Group repeats into one idea. Put the idea that would help most first, weighing how often the problem came up,
how much trouble it caused, and how easy a small fix would be to try. Return a numbered list in the chat.
For each idea, name what to build, point to the dated example that earned its place, and suggest the smallest
way to try it. A single well-supported idea is enough.
