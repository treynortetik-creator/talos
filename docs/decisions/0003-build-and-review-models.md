# 0003. Which model builds and which reviews

Status: decided 2026-11-15.

## Context

The rule that a builder and its reviewer are never the same model is old, but which model fills which seat changed, and the
repository said different things: `AGENTS.md` said Opus builds and Fable reviews, while the builder agent's own settings said
Sonnet. Reports and follow-ups carried corrections about who had reviewed what. A builder or reviewer starting from the
repo could not tell which was current.

## Decision

- **Opus leads and reviews.** The lead (the session that plans the work, lands branches and reads the diffs) and the
  reviewer run on Opus.
- **Sonnet builds.** Builders run on Sonnet at medium effort.
- **No Fable** in either seat.
- **One model never does both.** A change is never built and reviewed by the same model. With these seats that holds by
  construction. If a seat's model ever changes, this rule still holds.
- Which changes get a review, and how many rounds, is not decided here. It stays in the `talos-build` skill, "Review tiers".

## Why it matters

The decision is surprising without its context and has already drifted. A reviewer that shares the builder's model
shares its blind spots, so the independent read is the point; the owner's call is that Opus holds the seats where
judgement matters and Sonnet does the building.

## Consequences

- `AGENTS.md` ("Landing a change") and `docs/CI-MACHINES.md` say Opus reviews and Sonnet builds; they no longer name Fable.
- Historical records in the repo (audits, `docs/WINDOWS-PLAN.md`, the security notes) name Fable as the reviewer of changes made
  before this decision. They stay as written: they say who reviewed what at the time.
- A change to this decision means a new decision file that replaces this one, not an edit of the model names in other docs.
