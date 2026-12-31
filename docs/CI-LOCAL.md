# Local CI (`scripts/ci-local.sh`)

Pushes to `main` are checked on your own Macs, not in GitHub Actions (`.github/workflows/ci.yml` is manual-only). `ci-local.sh` runs
the jobs and posts each result as a commit status, `local-ci/<job>`. How the work is split over several Macs is in `docs/CI-MACHINES.md`
(not in the public copy). Each script's header has its options, limits and environment names.

```bash
scripts/ci-local.sh --pr 39                 # the PR's head commit
scripts/ci-local.sh --ref feat/x            # any branch, tag or sha
CI_MOD_REAL=1 scripts/ci-local.sh --pr 39 --jobs check,mod --no-status
```

**Do not `git pull` into a checkout while a hand run of `ci-local.sh` from it is waiting**: it reads its helpers from the checkout when it
uses them.

**The `mod` job needs `CI_MOD_REAL=1` on a hand run**, a default run included. It runs the real Claude Code CLI and may fetch a throwaway npm
copy, so it does that only on purpose; without the variable the job is red.

Options: `--jobs check,mod,image,desktop,mobile,nyx` (default the first five, exactly the ones named), `--full` (no job is skipped), `--quick`
(below), `--latest` (also the advisory latest-CLI mod run), `--no-status` (post nothing), `--keep` (keep the scratch worktree), `--reap` (clean
up after runs that died, then exit). `TALOS_CI_FORCE_DESKTOP=1` runs the desktop job even when no desktop path changed. Logs:
`~/.cache/talos-ci/logs/<sha>-<job>.log`, plus `<sha>-setup.log`; a rerun moves the earlier ones to `logs/prev/`. Exit 0 only if every job
passed.

There is no browser job and no browser test in the gate since 2026-12-11: a browser is broken live by hand instead.

## Running only what a change can affect

| What changed (all of it)                                                                                          | Jobs that run                 |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `apps/web`, `docs`, `CHANGELOG.md`                                                                                | check (+ mod, image)          |
| `apps/bridge`, `apps/relay`                                                                                       | check (+ mod, image)          |
| `apps/desktop` only                                                                                               | check, desktop (+ mod, image) |
| `apps/mobile` only                                                                                                | check, mobile (+ mod, image)  |
| `packages/protocol`, `packages/testkit`, `scripts/`, `pnpm-lock.yaml`, root config, or any path not in this table | all five                      |
| `apps/nyx` only (its source and its two npm locks)                                                                | nyx alone                     |

A change that spans classes runs the union. Desktop is whatever `ci-desktop-gate.sh` says, so a few bridge files also run it. The `nyx` job
needs a Postgres the machine already runs, named by `NYX_TEST_ADMIN_URL`; a machine without it neither runs nor posts `local-ci/nyx`.

**The base, per job.** Each job is compared with the last commit where **that job** passed (at most 30 commits back). A red or pending result
there means the job runs: a skip can never hide the job's own red. GitHub not readable: all five.

**A rerun runs everything.** A commit that already has a status of an earlier run gets all five.

A skipped job posts `success` with `skipped: no <job> inputs changed since <sha>`. Nothing is skipped with `--full`, `--jobs`, `--no-status`,
`TALOS_GUI_TESTS=1`, a release dispatch or the nightly.

**Test groups.** `scripts/test-groups.txt` sorts the tests of the `scripts` project; the gate, `step_vitest` and `ci-affected.sh kit` read it.

| Group                                                             | Runs in the gate                                                                                                                     | Runs in CI's check                                                                                                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `tool`: the gate, landing, CI runner, heavy lock, release helpers | when the gate's plan finds that the change reaches them                                                                              | never, only with `--full` by hand                                                                                                         |
| `kit`: installer, update, uninstall, kit                          | all of them when `install.sh`, `kit/`, Chronos or `scripts/install-*.sh` changed (not for `kit/VERSION` or `kit/CHANGELOG.md` alone) | when one of those changed; a release run and the nightly take the core: `root-install`, `kit/scripts/test-update.sh`, `uninstall-bughunt` |
| no group: leaks, tokens, private docs, security, docs             | when the change reaches them; always over 500 files                                                                                  | always                                                                                                                                    |

`scripts/test-lines.txt` holds the most lines of tests there may be (`scripts/test-lines.sh`): the gate refuses a change that goes over
it or raises it, and whoever lands lowers it. A hand-run `--checks-only` only warns.

### Before and at a landing

- `scripts/mergeable.sh` answers "can this land?" for the commit checked out here: a dry run against today's main, the gate's small checks,
  types with tsc, and the tests the gate's own plan names, all at once. Its last line is `MERGEABLE`, `NOT: <reason>` or `NOT ALL RUN`.
- `scripts/same-change.sh <old> <new>` says whether a move to another base changed anything, so that a review can follow the change.
- `scripts/land-numbers.sh` sets the setup kit's version and the test-line limit on the finished pile. Builders leave both alone.
- `scripts/wait-for.sh` waits in the background for a file, a commit on main or a GitHub status.

### Reusing the gate's result

The first push run can use a whole bridge suite passed by the gate on this Mac. That covers schedules, the rest, or either
local shard, including one taken back from another machine. A remote failure still fails `check`. The job log names each
step covered. The per-test file marks only the shards covered by the gate as `:gate`.

`reuse_gate_step` checks the commit, tree, user, settings, age and tool versions. The gate keeps both parts' output in
`~/.cache/talos-ci/gate-results/<tree>/bun-all.log` and its hash in the commit's `bun-all` record. A missing or changed
log, an older record without that proof, or any uncertainty runs the step. To turn reuse off, set `CI_REUSE=0` or
create `~/.cache/talos-ci/reuse-off`.

### The desktop job's kept checkout

The desktop job builds in `~/.cache/talos-ci/desktop-src`, one worktree moved to each commit, so SwiftPM compiles only what changed
(measured: 85 s for a release build in a fresh checkout, 21 s with one file changed). It is checked to be exactly the commit and clean;
on any doubt it is removed, the run builds in its own checkout and the job's log says why. The nightly, the hostile run and
`touch ~/.cache/talos-ci/desktop-fresh` use the run's own checkout too. All of these, and the kept checkout, share one Swift build folder,
`~/.cache/talos-ci/desktop-build`.
Do not work inside `~/.cache/talos-ci/desktop-src`: a job ends the processes that sit in it.

**A release builds from an empty build folder** (`CI_RELEASE=1`: the release run and the full pass): the run's own checkout, and a new
Swift build folder in the run's record (`~/.cache/talos-ci/runs/`), removed with it at the end of the run or by the clean-up of a killed
one. Still shared: the downloaded Swift packages (`~/.cache/talos-ci/swiftpm`) and the bundled tools' cache (`~/.cache/talos-ci/tools`:
downloads, each checked against its pinned sha256, and the `tmux` built from them, which is reused as it is).
That costs a few GB of disk while the run lasts (measured: 2.4 GB of build folder for the tests, the app and the universal build).

### One full pass

`scripts/full-pass.sh <sha>`, run by hand before the push from a clean checkout of exactly that commit, runs every job and step of the release run with
the runner's settings, from an empty environment, and posts nothing. Each job that is truly green (not skipped, not flaky, nothing `NOT RUN`, no sleep) leaves a record
under `~/.cache/talos-ci/gate-results/<sha>/`. It then counts for:

- **the release run**, only when dispatched on main with the number the pass printed (`full_pass`, or `RELEASE_CUT_PASS_NUMBER` for
  `release-cut.sh`): a job with a matching record is not run. Its status reads `passed on ..., not run now: from the full pass at HH:MM`,
  and ends `with warnings (see its log)` when the pass had warnings: such a pass is recorded too.
  With a well-formed number, the planner keeps required parts of `check` together on the release Mac. A wrong number runs
  the jobs there. A valid number still requires each job's record and intact log. A verified `check` covers `report-ci/fast`
  on a release, where fast has only typecheck and lint.
- **the gate of a push** (`gate.sh --push`, not `--full`), only with the same number, handed in as
  `CI_PASS_NUMBER=<number> scripts/gate.sh --push`; without it, or with another, every suite runs (and the gate says why, if the
  commit has records here). The check record
  answers the contract, bridge and Vitest steps, the desktop record the `apps/desktop` Swift build, the mobile record the iPhone packages it tests. The tests a release run leaves out
  still run, and so does every check. A rebase onto a new main is a new commit.

`nyx` gets no record (the pass is not given its database), so a release run that includes `nyx` runs it.

A record counts for the same commit and tree, machine, user, scripts and knobs, under 24 hours old (`CI_REUSE_MAX_AGE` can only shorten
that), at a time factor no higher than the reader's, with the same versions of node, pnpm, vitest, bun, swift, Xcode, python3, tmux and
macOS. The versions of Docker and xcodegen are not compared, nor is Claude Code's: the `mod` job runs the version the commit pins
(`plugins/talos-app-mod/CLAUDE_CODE_VERSION`). Never for the nightly or the hostile run. The log says why a job ran anyway.

A job red in a CI run, or a test step of the gate red on a checkout that was exactly the commit when the gate began, marks the commit: no
full pass record of it is used after that. A red CI job also removes that job's records of the same tree. The mark is kept with the
commit's records: a later CI run removes the folder, mark and records together, once nothing has been added to it or removed from it for
three days.

**Chronos on push and PR runs.** Its suite is left out when nothing it reads changed since the commit where it last really ran and
passed on this machine, with the same python and macOS (`ci-affected.sh chronos`). No such proof: it runs. Releases, the nightly,
`--full`, dispatches and reruns always run it.

The same off switch: `CI_REUSE=0`, or `touch ~/.cache/talos-ci/reuse-off`. A carried job in a release cut (`release-carry.sh`) must have run.

## Inside a run

CI installs dependencies before checking the records, so it can compare the installed tools. It runs `pnpm build` once if
any remaining job needs it. `check`, `mod` and `image` start together. `desktop` then `mobile` wait for `check`'s quiet group
(the contract suite, the bridge's `test/schedules/` files and Chronos's own suite), which runs with nothing else of CI beside it because
those tests give a real process 3 s to answer. Then the other bridge files, Vitest and the corepack installer tests run side by side. The
personal-data scan and `pnpm audit` only warn.

A run stops at the first red suite, and **every suite it leaves out is a log line, `NOT RUN: <suite> (<why>)`**. In release, `--full` and
nightly runs the check and desktop jobs never run at the same time (the heavy lane): together they made timing tests fail.

| Suite      | Workers          | Set by          | Measured alone                                              |
| ---------- | ---------------- | --------------- | ----------------------------------------------------------- |
| Vitest     | 40% of the cores | `CI_WORKERS`    | 9 workers 82 s · 5: 96 s · 3: 157 s                         |
| `bun test` | 40% of the cores | `CI_WORKERS`    | 1 process 435 s · 4: 132 s                                  |
| schedules  | cores ÷ 3        | `CI_SCHED_JOBS` | 1 process 579 s · 4: 154 s · 6: 118 s · 8: 113 s (18 cores) |

`apps/bridge/scripts/test-parallel.ts` is the `bun test` runner: one process per file, green only if every file exited 0 and reported at
least one test. A file also has a wall-clock limit, 5 minutes (`--file-timeout <seconds>` or `BUN_TEST_FILE_TIMEOUT`).

A run that ends any way at all cleans up after itself; the next run, or `ci-local.sh --reap`, does it for one that was killed.

## Before you push

Work in a worktree, run the gate, rebase on `main`, push. The rules every builder follows are one Claude Code project skill,
`.claude/skills/talos-build/SKILL.md`.

### The gate: `scripts/gate.sh`

It **refuses** on any failure, and when it cannot run at all. Its header has every step in order. A failed check stops it there; a failed test
step does not, and the end has one `gate: REFUSED: <step> failed (above)` line for each.

1. **typecheck**: `pnpm typecheck`, by **tsgo**; `TALOS_TYPECHECK=tsc` is the fallback, and the nightly runs one more pass with it.
2. **lint** (`biome check .`), notices, token shapes, no test retries, and the timing lint.
3. **personal**: `scripts/check-no-personal.sh` on the working tree, with the private list (`scripts/personal-denylist.txt`) from
   this checkout or the main checkout. When there is none it says so, and only the generic rules run.
4. **suites**: the tests of what changed since the merge base with `origin/main`, uncommitted and untracked files included. A docs-only
   change runs no suite.

`--full` runs every Vitest project and the whole bridge suite. `--base <ref>` measures the change against another ref. `--plan` prints
the steps and the suites' files and runs nothing. `--checks-only` leaves the suites out. The gate's Vitest runs with at most 7 workers
(`VITEST_MAX_WORKERS`).

**The same tree is not tested twice** (`scripts/gate/carry.sh`): a green pass of the same tree less than a day old is carried over, except the
files that always run fresh (`scripts/gate/always-fresh.txt`: approvals, sign-in, privacy, install and update). `GATE_CARRY=0` turns it off.
What it cannot stop: code running as the same user can write a record of the right shape for a later gate.

### The fast gate: `scripts/gate.sh --fast`

The pre-push gate, with CI as the safety net. It runs the checks, `vitest related`, and of the bridge tests only the changed test files, those
that import a changed file directly, and the guards that read one. **A test that opens a file it does not import marks what it reads with a
`// gate-reads: <pattern>...` line**, so a change to the file plans the test.

It runs the full gate instead, and says why, for a change to the keep-out list (`scripts/gate-fast-keepout.txt`), anything in
`scripts/gate-inputs.txt` or `docs/protected-paths.txt`, a deleted bridge file, or a selection over 60 bridge test files. A change to only
test files is fast whatever folder they sit in.

### Pushing: `scripts/gate.sh --push`

The one way builders and sessions push (`--push [--full] [<remote> [<branch>]]`, default origin main). Never `git push --no-verify`. It
refuses with a rebase in progress or uncommitted changes, then rebases, gates with `--fast`, takes the push lease (`refs/locks/push` on the
remote; it waits up to 60 minutes for another machine's), and pushes the gated commit by its sha. When `main` moved meanwhile it rebases and
gates again as far as needed, up to 3 times; a rebase that fails stops at once.

**An approved sha** (`gate.sh --push --approved <full sha> [--full]`, the option first). HEAD must be that sha, with no uncommitted or
untracked files. Nothing is rebased: that sha is pushed as it is, or nothing is.

| Exit | Meaning                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------- |
| 0    | `main` is the approved sha                                                                                                |
| 1    | refused (a bad value, another HEAD, a dirty tree, the gate failed, the push was refused): nothing pushed                  |
| 6    | `main moved to X; the approval was for Y`: nothing pushed                                                                 |
| 7    | not confirmed: the sha landed and `main` has moved on since, or `main` cannot be read or is elsewhere: look before acting |

### The pre-push hook

`pnpm install` turns on a pre-push hook (`.githooks/pre-push`, `scripts/pre-push.sh`) for the repo and every worktree of it. It
fails closed:

1. **The personal-data check of what is being pushed**: every commit's files and message, read from the commits. The private list and
   `scripts/private-docs.txt` are gitignored and exist only in the owner's main checkout; the hook looks for them there.
2. **The gate**, the fast one. The files being pushed must be the ones on disk: uncommitted edits to them, or another branch checked out,
   refuse the push. `GATE_FULL=1 git push` runs the full gate.

Set `TALOS_MACHINE` to the machine's fleet name in its shell. The commit hook adds `Machine: <name>` to each commit.
A fleet push warns if a commit is missing its machine name and continues. Leave `TALOS_MACHINE` unset for your own commits.

**The `Verified:` trailer (observe mode).** The hook also looks at each commit for a `Verified:` trailer: what was driven and where the
evidence is, or `Verified: none - <reason>` (`.claude/skills/verify/SKILL.md`). `TALOS_VERIFIED_TRAILER` (or
`git config talos.verifiedTrailer`) is `off`, `observe` or `enforce`; the default is **observe**: one line per commit lacking it,
and it never refuses a push. The owner decides when `enforce` goes on.

`git push --no-verify` skips the hook; that is the owner's own override, never a builder's. `git config talos.nohooks true` keeps
it off for good; `TALOS_NO_HOOKS=1 pnpm install` is for one install.

## The personal-data scan

`pnpm check:personal` (`scripts/check-no-personal.sh`) looks for names, emails, chat ids and machine paths that do not belong in a
repository. It loads the generic rules in `scripts/denylist.generic.txt`, plus any extra rules file named in `CHECK_EXTRA_RULES`. A rule with
a non-ASCII bracket set is refused: write those letters as an alternation. The pre-push hook and the gate stop on a hit. It still only
warns in the `check` job, in the cloud workflow, and for `/Users/` paths in `apps/desktop/scripts/guards-test.sh`.

### The personal-data watch

The private list lives on one Mac only, so a push from any other machine passes the generic rules alone. The watch closes that gap within
minutes. Start it on the Mac that holds the list, from its main checkout:
`bash scripts/personal-watch.sh --rules "$PWD/scripts/personal-denylist.txt"`, then relay its stdout. `--once` runs one pass; `--scan-main`
checks the whole main tree. `scripts/check-ref-personal.sh <ref> [<base>]` checks every commit in base..ref by hand (exit 0 clean, 1 hits,
2 an error). Neither script prints the matched text: open the named rule line to see what it looks for.

## Several runs at once

| Setting               | Default                | Meaning                                                                                                    |
| --------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| `CI_SLOTS`            | 3                      | Runs that may go at once, never more than `CI_MAX_SUITES` (2). Extra runs queue.                           |
| `CI_MAX_LOAD`         | 14                     | A new run waits while the 5-minute load average is above this. `0` turns the check off.                    |
| `CI_LOCK_TIMEOUT`     | 3600                   | Seconds a run waits for a slot (or a job waits for a mutex) before giving up.                              |
| `TALOS_CI_IMAGE_PORT` | 18080                  | Slot 1's image-test port base; slot N uses this + 100·(N−1).                                               |
| `TALOS_CI_CACHE`      | `~/.cache/talos-ci`    | Locks, logs and caches. A different one gives a separate set of slots.                                     |
| `CI_WORKERS`          | 40% of the cores       | Workers per big suite, see above.                                                                          |
| `CI_REPO`             | from `gh repo view`    | `owner/name` to post statuses to.                                                                          |
| `CI_STATUS_WHERE`     | the machine's own name | What a status says it ran on ("passed on ci-runner in 41s").                                               |
| `CI_WT_BASE`          | `$TMPDIR`              | Where scratch worktrees go.                                                                                |
| `CI_SLEEP_GUARD`      | off                    | `1` fails a job the Mac slept through instead of warning. Without it, "with warnings" in a status says so. |

Each run gets its own scratch worktree (your checkout is never touched), temp dir, ports and container names. Two runs of one commit never
test at once: the second waits and takes the first one's results. If the PR moved while a run waited, it tests the new head.

To see who holds what: `cat ~/.cache/talos-ci/locks/*/what`. Nothing needs clearing by hand after a crash: the next run
takes the dead run's slot over. `scripts/ci-lock-stress.sh <copy of ci-local.sh> [rounds]` stresses the locks after a change to them.

### The heavy lock and its guard

`scripts/heavy-lock.sh run <name> -- <cmd>` queues the gate's suites, the desktop Swift suites, stress loops and evals on the machine's heavy
lock; `heavy-lock.sh status` shows each slot's holder and the queue. A wait ends after `HEAVY_LOCK_TIMEOUT` (3600 s; a push gate 14400 s)
with exit 75.

**Heavy slots.** The lock is `TALOS_HEAVY_SLOTS` slots wide, else the first line of `~/.cache/talos-ci/heavy-slots`, else **4**. The first K are
CI's (`TALOS_CI_SLOTS`, else `~/.cache/talos-ci/ci-slots`, else **2**); gates, loops and evals take the rest. Each slot's command gets its own
tmux socket prefix (never `talos`), web-spec port and `TMPDIR`. The desktop mutex (`heavy-lock.sh desktop`) stays one: Swift desktop suites
never run two at a time. Check pty headroom before raising the slots: `sysctl kern.tty.ptmx_max` against the peak one gate uses
(`ls /dev/ttys* | wc -l` while it runs).

**Gate and CI take turns (one Mac).** A gate's hold and a CI run never overlap, because together they fail timing-sensitive tests; the whole
rule is in the header of `scripts/ci-local/turn.sh`. Nobody is stopped. A waiting gate goes before a waiting CI run, until that run has
waited behind `CI_TURN_PASS_MAX` gates (2) or `CI_TURN_PASS_MAX_S` seconds (1800). A CI run gives way to a waiting gate between its holds.
A gate that waits too long fails closed (exit 75); a CI run goes ahead after `CI_TURN_MAX_S` (3000 s), with an alert. A checked
`gate.sh --push --red-main` gate goes before everyone. The nightlies start only on an empty queue. Off: `CI_TURN=0`, or a `turn-off` file in
the cache.

`node scripts/push-latency.ts` prints, for each of the last pushes, the lock wait, the gate's own run and the re-gates; `--review` does it for
the last reviewed PRs.

Load testing goes through `scripts/cpu-burn.sh [--cores N] [--seconds S] -- <cmd>` and nothing else: it takes the heavy lock itself, caps the
run at 600 s, and stops every burner on its way out.

`scripts/heavy-guard.sh` may hold a heavy job back for memory, load or a booked window. **It is off until a machine turns it on**
(`heavy-guard.sh init --min-free-pct 40 --bookings`; `heavy-guard.sh off --yes`):

| Setting                    | Turns on                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `HEAVY_GUARD_MIN_FREE_PCT` | the memory floor: not now when free memory is below this percentage (40 suits a 32 GB Mac)  |
| `HEAVY_GUARD_MAX_LOAD`     | the load limit on the 1-minute load. No default, and only for machines that are not runners |
| `HEAVY_GUARD_BOOKINGS=1`   | booked windows (`book`)                                                                     |
- `heavy-guard.sh ask <gb> [who]`: may work that is not a Talos job start now? 0 go, 75 not now.
- `heavy-guard.sh book <who> 14:00 16:00 model eval` holds every other heavy job back in that window; `unbook <who>` removes it.
- `heavy-guard.sh status` shows memory, load, bookings, the queue and possible strays. **The guard lists and refuses; it never stops,
  signals or reprioritises anyone's process.** Stopping a job is its owner's act, by pid.

### The window-opening desktop tests

More than 400 desktop tests open real windows (`apps/desktop/Tests/TalosDesktopGuiTests`) and run only with `TALOS_GUI_TESTS=1` in a
logged-in session. The runner does not set it, so they are not in the default run.

### Disk space on the runners

Self-hosted jobs check the workspace filesystem first. The repository variables `CI_DISK_WARN_GB` and `CI_DISK_FAIL_GB` are whole GB
(defaults 50 and 10): below the first a warning, below the second the job fails. The Linux image job prunes unused Docker build cache down
to `CI_DOCKER_CACHE_KEEP` (`20GB`). The Mac jobs never prune: the Mac's Docker is the owner's own.

## A fast answer: report-ci/fast

The early report takes typecheck and lint from this run's `check`. A failure of either fails both. If the result is missing,
fast runs its own checks. The nightly still runs its second compiler pass. Fast also runs the unit tests reached by the
change since the last green check. With no base, or when a `package.json`, `vite.config.*` or `vitest.config.*` change
would select every test, it reports typecheck and lint alone. The required suite stays in `check`. Fast has no vote on main.

### Checking the time saved

Look in the workflow output and `~/.cache/talos-ci/logs/<short-sha>-<job>.log`. These estimates overlap.

| Run                                                           | What to look for                                                                                                      | Estimated saving      |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------- |
| 1. Main release with a valid pass and a split normally on     | Plan keeps check local. The release check status names the full pass.                                                 | 4–8 min elapsed       |
| 2. Push changing a package or test config with a green base   | Fast says typecheck and lint only. Check runs Vitest once, locally or as a part.                                      | 90–470 runner seconds |
| 3. First push after a whole bridge gate with one remote shard | Check names the local `step_bun_shard1` or `step_bun_shard2` as reused. The other shard still reports.                | 40–90 runner seconds  |
| 7. Run with check and fast                                    | One workspace typecheck and lint in check. Fast cites check. With a verified release pass, both cite the earlier log. | 10–35 runner seconds  |
| 8. Release with all build users covered                       | Setup shows the frozen install and `no build needed`. A mobile or check job without proof still triggers the build.   | 5–20 s elapsed        |

## The quick check: `--quick`

`scripts/ci-local.sh --quick` is what a push to `main` gets in place of the five jobs when the repository variable `CI_PUSH_MODE` is
`quick`: the personal scan (a warning), typecheck, the mod's typecheck, lint, and the unit tests the change since the last passed
`local-ci/quick` or full `local-ci/check` can reach. It stops at its first red step and posts `local-ci/quick` and nothing else.

- A red one is a red main; a pass never moves `green`. A full
  run is a dispatch of the commit: `gh workflow run ci-runner.yml -f ref=<sha> -f run_anyway=true -f release=true`.
- Run by hand: `scripts/ci-local.sh --ref <sha> --quick` (add `--no-status` to post nothing). `--jobs` and `--full` are refused with it.

## A test that failed once

Nothing retries (the owner's rule, since 2026-11-21): a failed test fails, in every job, so a flake is seen and fixed at its cause.
`scripts/ci-no-retries.test.ts` keeps it so.

## When a job goes red: `scripts/red-triage.ts`

`node scripts/red-triage.ts <sha> <job>` (or `--log <path>`, or `--gate-log <path> [<sha>]`; `--dry-run` only prints, `--parse-only` reruns
nothing) names the failing tests, reruns each failing file 5 times alone and 5 times under load under the heavy lock, and labels each
failure. It changes no status; the report goes to stdout and, as an alert, to the lead.

- **APP-likely**: it fails in every alone run.
- **RUNNER** or **TEST**: the error names the machine (port, disk, memory, browser, simulator) or the test itself; **TEST** also when it is
  flaky alone or fails only under load.
- **NO-REPRO**: it passed every time. **UNKNOWN**: no result.

Not covered: Swift reruns, Python (kit) tests, and the mod, image and mobile jobs.

## git never waits for a person

`ci-local.sh` and `ci-runner.sh` never let git ask for a credential, and stop a call to the remote after `CI_GIT_LIMIT` (300 s). A failure
line that says `no credential?` means that: sign git in on that machine. A `.lock` file it names was left alone, since another git may own it.
