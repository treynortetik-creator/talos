# 0003. Which model builds and which reviews

Status: decided 2026-11-15.

## Decision

- **Opus leads and reviews.** The lead (the session that plans the work, lands branches and reads the diffs) and the
  reviewer run on Opus.
- **Sonnet builds.** Builders run on Sonnet at medium effort.
- **No Fable** in either seat.
- **One model never does both.** A change is never built and reviewed by the same model. With these seats that holds by
  construction. If a seat's model ever changes, this rule still holds.
- Which changes get a review, and how many rounds, is not decided here. It stays in the `talos-build` skill, "Review tiers".

A reviewer that shares the builder's model shares its blind spots, so the independent read is the point.

A change to this decision means a new decision file that replaces this one, not an edit of the model names in other docs.
