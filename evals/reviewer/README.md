# The reviewer eval

Past changes that hid a real bug, each with the finding a good review produces for it. It measures how well a reviewer
(a prompt and a model) finds what our reviews have caught before.

- `prompt.md`: a generic adversarial reviewer prompt. A private prompt can be scored the same way with `--prompt <path>`.
  `prompt-v1.md` is the first version, kept to compare runs before and after a change to the prompt.
- `cases/<id>/`: one bug each.
  - `case.json`: `base` (the commit before the change), `buggy` and `fix` (where it came from, for people), and `expect`:
    the finding a review must produce. That is the `file` (or any of a list), an optional `lines` range (with ten lines of
    slack), the minimum `severity`, and `must`, a list of groups of regular expressions. Every group must match the finding's
    `summary` plus `failure_scenario`; any one pattern in a group is enough. `decoys` are things a review should not flag.
  - `change.patch`: the change, stored, so a history rewrite cannot break the case.
  - `README.md`: what the bug was, and what caught it.
- Held out: `files-put-unlink-race`, `setting-sources-instructions`, `wsl-interop-vm-wide` and `wsl-mount-propagation`
  were added after `prompt.md`'s two rule lines and cap were tuned on the first eleven, so they measure it on bugs it was
  not shaped by. Report their recall apart from the rest.
- `results/`: gitignored. One folder per run, holding each case's review, its raw answer and `summary.json`.

## Running it

```
node scripts/reviewer-eval.ts run                      # every case, Fable, prompt.md
node scripts/reviewer-eval.ts run --case files-put-fold --model haiku --max-cases 1   # a cheap check of the harness
node scripts/reviewer-eval.ts run --prompt ~/private/reviewer.md
node scripts/reviewer-eval.ts run --select             # the checklist replaced by the reliability selector's rows (below)
node scripts/reviewer-eval.ts check                    # every case is well formed and has its patch (no model)
```

It needs a logged-in `claude` and a full clone (each case's base is read from the history). The gate and CI never run it:
each case is a paid review. For each case the tree at `base` (without `evals/`) is copied into a fresh repository with a
single commit, and the patch is staged on top. So the review sees the change and the code around it, but no history that
could lead it to the fix. Claude Code then reviews it headless (`claude -p --output-format json`), with read-only tools, a
turn limit and a time limit. It runs with `--strict-mcp-config`, so none of the machine's own MCP servers start (a messaging
plugin must not start a second poller). `--claude-args '<JSON array>'` adds arguments, for example
`'["--settings","<a file that turns the machine's plugins off>"]'`. A case whose temp folder will not go away is left in
place and named; the run goes on.

## The paired pilot: `--select`

`--select` (a bare flag) replaces the prompt's "Where defects hide" checklist with the rows that `scripts/reliability-select.ts`
picks for that case's `change.patch` (the table `docs/RELIABILITY.md` and the rules of `CODING_STANDARDS.md`, both read from the
repo's HEAD, never the working tree), plus a line inviting the reviewer to name another class the change plainly breaks. The
incident column is never sent. Both arms, with or without the flag, also get the pinned `CODING_STANDARDS.md` text, because the case
trees do not have that file; so the pair differs only in the checklist. Run both with the same `--model`, `--max-turns` and
`--claude-args`, then `compare` the two folders.

Each case's turns and cost (`num_turns`, `total_cost_usd` of Claude Code's result) go to `summary.json` (`usage`, `spend`) next to
the held-out split (`split.heldOut`, `split.main`). A case that could not be reviewed (a staging error, a timeout, a max-turns exit,
an answer with no review JSON) is `incomplete`: listed with its reason, left out of every recall figure, never a miss. Its spend counts, except where a
review reported none (a timeout, say): that spend is unknown, so the totals are then a lower bound and `spend.unknown` names the
cases. `summary.json` also records what the run pinned (`pins`: the HEAD sha and sha256 digests of the standards text, the catalog
and the prompt). `compare` reports recall over the cases complete in BOTH runs, lists the unpaired ones apart, and opens with a
warning when the two runs pinned another HEAD or other standards. A paid run needs the owner's OK; nothing in the gate or CI
starts one.

## Scoring

Deterministic, with no model judging. A finding meets an expected one when it is in the file (and lines), at most one step
below the expected severity, and matches every `must` group. The case's severity is the right one by the prompt's own bar;
one step below still found the bug. A case is a **hit** when every expected finding is met, or with `expect_mode: any` (a
change that hid several real bugs) when one is. A miss whose closest finding is in the right file is reported as **near**:
the wording may be right and the anchor too strict. Widening an anchor is a reviewed commit, never automatic.

A run reports:
- recall: cases hit;
- findings found: expected findings met, across all cases;
- hit@5 and precision@5: the same from the first five findings only, which is what a reader acts on;
- severity: exact, higher or lower than the case's;
- findings per case, and how many matched nothing;
- decoys flagged.

`node scripts/reviewer-eval.ts compare <run> <run>` puts two runs side by side, for example
`run --prompt evals/reviewer/prompt-v1.md` before a prompt change and `run` after it.

## Adding a case

```
node scripts/reviewer-eval.ts add <id> --base <sha before> --buggy <sha> --fix <sha> --title "<the bug, in a sentence>"
node scripts/reviewer-eval.ts add <id> --base <sha> --patch <file> ...   # a change that was never committed
```

Then fill in `expect` and `README.md`, and run `check`. A stored patch must pass `bash scripts/check-no-personal.sh`, as
every file in the repository does.
