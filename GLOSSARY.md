# Glossary

Words that carry a special meaning in this repository's code and docs, or that mean two things. Where a word has two
meanings, both are given; the context decides, and a report should say which it means. For the code, the code wins.

## Who and what runs the app

- **owner**: the one person whose Talos this is. Their signed messages are the only instructions the agent acts on;
  everything else is data (`docs/AGENT-GUIDE.md`, "Safety rules that are easy to break").
- **main (the session)**: the owner's main agent session. It answers every thread that has no session of its own, and it is
  the only session that reaches the relay. Docs often write it "Main".
- **`main` (the branch)**: the git branch every change lands on. When a build doc says "red main" or "push to `main`", it
  means this one. Code font marks the branch; the session is plain "main" or "Main".
- **thread**: one conversation lane in the app, with its own name, topic and colour. The main session answers it unless the
  thread has its own session (`docs/THREADS.md`).
- **sub-thread**: a thread that sits under one other thread (`parent_id`), one level deep (`docs/THREADS.md`, "Sub-threads").
- **worker**: the interactive `claude` session the desktop supervisor runs for a thread that has "Own session" turned on. It
  is started on the thread's first message and parked when idle (`docs/OPTION-C.md`).
- **lead (thread lead)**: a worker given a role, a memory and a boot file in its own folder, so it does not inherit the main
  agent's rules (`docs/OPTION-C.md`, "Leads"). In the build docs, "the lead" is also the session that lands other machines'
  branches on `main` (`.claude/skills/talos-build/SKILL.md`, "Words used below").
- **peer**: another Talos install of the same owner, linked with `talos-app peer` (`docs/LINKED-AGENTS.md`). In protocol and
  review talk, "an older or newer peer" is simply the other end of a connection, such as a phone that has not reloaded.
- **card**: an item in the app that asks the owner to approve or answer something. Anything that sends, posts, deploys, pays
  or deletes goes through a card the owner approves. Card kinds are listed in `CARD_KIND_TABLE`
  (`packages/protocol/src/models.ts`).
- **handoff (the tool)**: the agent tool `handoff`, in which the main session gives a thread's lead a task and the lead
  answers with a result or a block (`docs/OPTION-C.md`, "Hand-offs"). Nothing to do with git.

## Who builds and who reviews

- **builder**: an agent that makes one scoped change in its own worktree, from a brief that opens with "Done looks like". It
  builds on Sonnet (`docs/decisions/0003-build-and-review-models.md`).
- **reviewer**: a read-only agent that reviews someone else's change and returns findings. It reviews on Opus, and is never
  the same model as the builder.
- **machine**: one computer that builds, tests or lands changes, named by its fleet name (`scripts/talos-machine.sh`), never
  by its host name.
- **fleet**: the set of those machines. Its shared state lives on origin under `refs/fleet/` (stop signals, claims).
- **Pantheon**: the orchestrator session of the build fleet (a lead, in the thread-lead sense above). People also use the
  name for the fleet as a whole.

## Landing a change

- **gate**: `scripts/gate.sh`, the checks every push passes: typecheck, lint, the personal check, the size budget, the
  timing lint, then the tests the change touches. It is the only way onto `main`.
- **lease**: the short exclusive hold that `gate.sh --push` takes on `main` so one push lands at a time. It is separate from
  the heavy lock (`scripts/heavy-lock.sh`), which limits how many heavy jobs run on one machine.
- **landing**: a change reaching `main` through the gate, either by its builder (`gate.sh --push`) or by the lead from a
  handoff branch or a plain branch. The landing note is the report that goes with it (sha, review rounds, evidence).
- **handoff (the branch)**: a git branch named `handoff/<sender-machine>/<name>`, which a machine that cannot run the gate
  pushes so a faster machine can land it with `gate.sh --push --from` (`.claude/skills/talos-build/SKILL.md`, section 6).
  Nothing to do with the `handoff` tool.
