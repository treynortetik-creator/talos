# Local CI (`scripts/ci-local.sh`)

> **2026-12-21: CI is Mac-only.** The Titan, Titan shard, Linux Titan, check-on-Titan and Hestia lanes are removed, with
> `CI_TITAN_*`, `CI_HESTIA`, `CI_CHECK_WAIT`, `CI_CHECK_PART`, `CI_REMOTE_JOBS`, the macOS check subset and `ci-runner.sh fallback`.
> Everything below about those, `linux`, `report-ci/linux`, `report-ci/check`, `report-ci/image` and `ci-part/check` describes removed
> machinery; read it as history (see `docs/CI-MACHINES.md`). `report-ci/fast` and `report-ci/superseded` are still posted.
> The archive tag `archive/linux-windows-2026-12-21` marks a main from just before the removal, with all of it.

Pull requests and pushes to `main` are checked on your own Macs, not in GitHub Actions (`.github/workflows/ci.yml` is manual-only). `ci-local.sh` runs
the same jobs and posts each result as a commit status, `local-ci/<job>`. A second machine can run the same
script from a workflow:

```bash
scripts/ci-local.sh --pr 39                 # the PR's head commit
scripts/ci-local.sh --ref feat/x            # any branch, tag or sha
scripts/ci-local.sh --pr 39 --jobs check,mod --no-status
```

The script is in parts: `scripts/ci-local.sh` (the options, the run itself, and the results) sources, in place, the files in
`scripts/ci-local/`: `locks.sh` (locks, run records, statuses, reaping, slots, the suites mutex), `machine.sh` (sleep and wake,
slot environment, network git, time limits, the iOS simulator), `settle.sh` (a main push run waits for a quiet head before any slot:
docs/CI-MACHINES.md, "A main run waits for a quiet head"), and one file per job group: `jobs-check.sh`,
`jobs-mod.sh`, `jobs-image.sh`, `jobs-swift.sh`. A copy of `ci-local.sh` needs the `ci-local/` folder beside it; without
it the script stops at once (exit 64). The desktop gate (`ci-desktop-gate.sh`) watches the folder as it watches the script. The parts are read before any wait, so a run keeps
the job code it started with; the helpers it runs later (`ci-affected.sh`, `ci-desktop-gate.sh`, `ci-flake-vitest.ts`,
`ci-swift-retry.sh`) are still read from the checkout when used, so **do not `git pull` into a checkout while a hand run of
`ci-local.sh` from it is waiting** (the runners are not exposed: one job each, in a workspace nothing changes meanwhile).

**The `mod` job needs `CI_MOD_REAL=1` on a hand run.** It runs the real Claude Code CLI (`claude plugin validate`, `plugin test`) and, when the local one is not the pinned version, a throwaway npm copy fetched over the network. It does so only on purpose: `claude_at` (`scripts/ci-local/jobs-mod-browser.sh`) refuses with one line, and the job is red (never a pass, never "not tested"), unless `CI_MOD_REAL=1`. `ci-runner.sh` sets it for every CI run; a hand run says it: `CI_MOD_REAL=1 scripts/ci-local.sh --pr 39 --jobs mod` (a default `--jobs` list includes `mod`, so it needs it too). `ci-local.sh` keeps it out of every job's environment, and the test environment builders drop it, so a test (or a probe) never reaches the real CLI or npm. A `plugins/talos-app-mod/CLAUDE_CODE_VERSION` that is not `digits.digits.digits` (or `latest` for `--latest`) is refused the same way: an empty one once became `npm exec @anthropic-ai/claude-code@`.

Options: `--jobs check,mod,image,desktop,mobile` (default all five, exactly the ones named; `browser` is not a job: the browser tests were cut on 2026-12-11 and a browser is broken live by hand instead), `--full` (no job is skipped, see "Running only what a change can affect"), `--latest` (also the advisory latest-CLI mod run),
`--no-status` (post nothing), `--keep` (keep the scratch worktree), `--reap` (stop and clean up after runs that died, then exit). `TALOS_CI_FORCE_DESKTOP=1` runs the desktop job even
when no desktop path changed (only a hand run needs it; `apps/desktop/scripts/review-d0-test.sh` uses it as its control; `ci-local.sh` keeps it out of every job's environment). A commit that is already on `origin/main` runs the desktop and mobile jobs with no flag at all, unless "Running only what a change can affect" shows the change cannot reach them. Logs: `~/.cache/talos-ci/logs/<sha>-<job>.log`, plus `<sha>-setup.log`. A rerun of the same commit moves the earlier ones to `logs/prev/<sha>-<job>.<time>.log` first. Exit 0 only if every
job passed.

## Running only what a change can affect

A run used to start every job for every commit, so a one-line docs change waited for Swift. `scripts/ci-local.sh` now asks
`scripts/ci-affected.sh` which jobs the change can reach, runs those, and answers the others at once.

| What changed (all of it)                                                                                          | Jobs that run                 |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `apps/web`, `docs`, `CHANGELOG.md`                                                                                | check (+ mod, image)          |
| `apps/bridge`, `apps/relay`                                                                                       | check (+ mod, image)          |
| `apps/desktop` only                                                                                               | check, desktop (+ mod, image) |
| `apps/mobile` only                                                                                                | check, mobile (+ mod, image)  |
| `packages/protocol`, `packages/testkit`, `scripts/`, `pnpm-lock.yaml`, root config, or any path not in this table | all five                      |
| `apps/nyx` only (its source and its two npm locks)                                                                | nyx alone                     |

The `nyx` job is a sixth, outside the five: it is selected only by a path under `apps/nyx` (alone, it skips check, mod and image; with other paths it is added to what they select), runs `npm ci` in `apps/nyx` and `apps/nyx/web`, then Nyx's typecheck and tests against a Postgres the machine already runs, named by `NYX_TEST_ADMIN_URL` (no default: the job fails at once without it). It is never in a default run for a Talos-only change. Only a machine with `NYX_TEST_ADMIN_URL` set (the runners set up for it) puts nyx in a default run or the plan, so any other machine neither runs nor posts `local-ci/nyx`, and the verdict never waits for it; a run that names `--jobs nyx` without the variable still fails at once. A `ci-runner.yml` dispatch may name `nyx` in `jobs` (alone or with the five), which is how a red `local-ci/nyx` on a release commit is requeued; it posts `local-ci/nyx` only, and on a tree without `apps/nyx` the job is "NOT RUN: no apps/nyx in this tree" (an error, never a pass). On such a machine a change under `apps/nyx` alone leaves nothing else to select, so the six run as for a run that cannot plan.

Mobile does not read the web app: its `package.json` says the shell loads the relay origin and ships no web assets, and its tests do read `apps/web` (`apps/mobile/test/config.test.ts` reads `../../web/src`), which is harmless: the `check` job runs that test and is never skipped. `mod` and `image` are short (3 s and 15 to 30 s) and nothing here proves they can be dropped, so they always run. A change that
spans classes runs the union: web and desktop together run check, desktop (+ mod, image). One unknown path anywhere in
the change runs all five: the default is more, never less. Desktop is whatever `ci-desktop-gate.sh` says (it is still the one list
of desktop paths; `ci-affected.sh` asks it, so there is no second gate). So two bridge files also run desktop, because desktop
tests read them: `apps/bridge/src/claude-env.ts` and `apps/bridge/test/fixtures/agent-instructions/worker.txt`. Renames count
both paths (`--no-renames`) and a deleted file is a change. Names are read NUL-separated, so spaces, quotes and newlines in a path are one path.

**The base, per job.** Each job is compared with the last commit where **that job** passed, not with the parent and not with
the last all-green commit: another job's red says nothing about this job's inputs, so main's overall colour does not matter. The
inner commits of a push get no status ("Pushing to main"), so a parent can be a commit nobody tested. `ci-affected.sh plan`
starts at the parent of a commit that is on `origin/main` (at the merge-base with `origin/main` for a PR) and walks the
first-parent line back, at most 30 commits, reading each commit's statuses once. Per job, the nearest commit with a result for
that job decides: a final pass (`passed on ...`, `passed on retry` included, which the verdict also counts green) is its base;
`pending`, `failure` or `error` there means no base, and **that job runs**: a skip can never hide the job's own red, or a result
not in yet. A commit where the job has no status, or was skipped, is walked past, and what it changed counts, because the diff is
taken to the base. The job then skips only if `affected_jobs` (the path table above, the one list) says the diff from its base
cannot reach it; `check`, `mod` and `image` are reached by every diff, so they always run. Nothing found in 30 commits: that job
runs. GitHub not readable (`gh` failing is not "no status", for the head or for any commit on the walk), no repository, a missing
script: all five. The statuses are read from GitHub, so the base can come from either machine.

**A rerun runs everything.** If the commit being tested already has any `local-ci/*`, `ci-part/*` or `report-ci/*` status
of an earlier run, whatever its state, the plan is all five and no base is looked for. The statuses of this workflow attempt
(`CI_ATTEMPT_URL`, or on the runner the same link made from `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`) are not an earlier run (docs/CI-MACHINES.md, "The rerun rule and this attempt"). The statuses are the sign of an earlier run, and that run may have failed a job this
commit's own change cannot reach: a skip proved against a base that has gone green since would post `success` over that
failure. This covers the GitHub re-run button and `scripts/ci-local.sh --ref <sha>`. A first run posts its `pending`
statuses only after the plan, so it never sees its own.

**What a skipped job says.** The job is not started (it takes no mutex and no slot time) and the run posts `success` with the
description `skipped: no <job> inputs changed since <sha>`, the commit where that job last passed, and nothing before it (no
`pending`). It is not "passed on": `verdict` lists it apart ("skipped, no affected files") and treats a commit with such skips as a
verdict, **only when the description is exactly those words, for that job, with a commit sha, and the job is not `check`** (the
older words `skipped: no affected files` count the same way). Every other skip text ("skipped (swift is not installed)",
"skipped (no desktop changes)") is still no verdict. A skip chain is honest by induction: each skip is proved against a commit
where that job really ran and passed, and every change since is in the diff.

**When nothing is skipped.** `--full`; `--jobs` (it names exactly what to run); `--no-status` (a skip is a posted status, and a
run that posts nothing has nowhere to say it); `TALOS_GUI_TESTS=1` or `TALOS_CI_FORCE_DESKTOP=1` (the GUI desktop tests read
`apps/web`: the companion harness imports `apps/web/src`, and a test reads `apps/web/src/theme/tokens.css`); a rerun of a commit
that already has `local-ci/*` statuses (above); and every `workflow_dispatch` of the runner (`ci-runner.sh run` adds `--full`):
a manual trigger is the full run; and the nightly (`schedule`, 09:17 UTC), which tests main's tip with `--full` (and runs the
bridge's security fuzz for 60 s, `TALOS_FUZZ_MS=60000`, instead of 8 s), in its own
concurrency group that never cancels or is cancelled by a push run. `gh workflow run "CI runner" -f ref=main` is one by hand. A
waiting `--full` run never takes over a non-full run's result for the same commit (`--full` is part of that key). Pushes and
pull requests skip. The job-level gates in `job_desktop` and `job_mobile` are unchanged and still apply to a job that runs.

**The install and kit tests inside `check`.** `scripts/root-install*.test.ts` (one suite in four files, so vitest runs them side
by side: 155 s as one file, 56 s split) and `scripts/kit-tests.test.ts` (every `kit/scripts/test-*.sh`, and `kit/scripts/self-test.sh` itself, a required member run with its suites left out: a kit change cannot pass the gate or CI while it fails) are most of the vitest
step. `kit/scripts/test-default-agent.sh` runs `self-test.sh` on a rendered agent folder, and `self-test.sh` runs 17 of those same
suites again; `kit-tests.test.ts` sets `TALOS_SELF_TEST_SUITES=skip` so they run once, on every run (that script: 216 s before,
13 s after). The whole self-test inside an agent folder, as an owner's upgrade runs it, is `scripts/root-install-v1-gate.test.ts`. Beyond
that, a run that is not full leaves all of them out when `ci-affected.sh kit` says no installer or kit file changed (next section).

**Test groups.** `scripts/test-groups.txt` sorts the tests of the `scripts` project; the gate, `step_vitest` and `ci-affected.sh kit` read it.

| Group                                                             | Runs in the gate                                                                                                                     | Runs in CI's check                                                                                                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `tool`: the gate, landing, CI runner, heavy lock, release helpers | when the gate's plan finds that the change reaches them                                                                              | never, only with `--full` by hand                                                                                                         |
| `kit`: installer, update, uninstall, kit                          | all of them when `install.sh`, `kit/`, Chronos or `scripts/install-*.sh` changed (not for `kit/VERSION` or `kit/CHANGELOG.md` alone) | when one of those changed; a release run and the nightly take the core: `root-install`, `kit/scripts/test-update.sh`, `uninstall-bughunt` |
| no group: leaks, tokens, private docs, security, docs             | when the change reaches them; always over 500 files                                                                                  | always                                                                                                                                    |

A change of more than 500 files runs the whole suites of the areas it touches in the gate (`plan_areas` in `scripts/gate/plan.sh`), not every
suite. `scripts/test-lines.txt` holds the most lines of tests there may be (`scripts/test-lines.sh`): the gate refuses a change that goes over
it or raises it, and whoever lands lowers it. The gate's Vitest runs with at most 7 workers, as CI's; `VITEST_MAX_WORKERS` changes that.

The earlier audit (`docs/CI-AUDIT-2026-10-31.md`) declined to skip beyond desktop and mobile because a skip is the one change that
can turn a real failure green. This is the owner's call to take it; the red-base rule, the exact-words rule and the full-run
trigger are what keep it from doing that. Tests: `scripts/ci-affected.test.ts`.

### Reusing the gate's result

A commit that lands through `gate.sh --push` has already had its tests run by the gate, on exactly that tree. When that run was the
whole bridge suite (any change under `apps/bridge/` plans it: `bun-all`), the CI run of the same sha on the same Mac does not run it
again: `step_bun_schedules` and `step_bun_rest` are one suite split in two (`--only` and `--skip` of `test/schedules/`), and the gate
ran all of it. What the gate runs as a touched set (`vitest related`, the fast gate's few files, the planned e2e and browser specs)
is not a CI job's suite, so it is never reused; neither are `typecheck` and `lint` (together 20 s of a 900 s `check`, not worth a
rule), `contract`, Chronos, the Vitest suite and `browser`. `gate.sh --push` runs the whole Vitest suite only for a change of more
than 500 files (else only a hand-run `gate.sh --full` does), and no `vitest-all` record is taken.

**The record.** `gate.sh` writes `<cache>/gate-results/<sha>/bun-all` (key=value lines, `end` last) when the step passed with exit 0,
no excuse (`GATE_EXCUSE_OUT` did not grow), the work tree exactly the commit before and after it (no change, no file git does not
know: `git status --porcelain --untracked-files=all` empty) and the same HEAD. It holds the sha, the tree, the step and its exact
command, the gate's id (`<date>-<pid>`, printed as `recorded for CI: bun-all at <sha7> (gate <id>)`), the time, the machine
(`hostname -s`), the user, the time factor as the tests read it, the heavy slots, the bun version and one line per knob that changes
what a test does (`TALOS_*`, `BUN_*`, `NODE_OPTIONS`, `TZ`, `CI_HOSTILE`, `CI_NIGHTLY`) as `env.NAME=<sha256 of the value>`, never the
value. `ci-local.sh` removes records older than three days (`find -mtime +2`) on each run. Before its step, the gate removes the record of the same sha and step, so a pass never outlives a later red, excuse or untidy tree of the same commit; and the step runs with `CI=true`, as in CI (under it bun refuses a committed `.only` and a missing snapshot, which a plain local run passes and no lint catches).

**The rule, in `reuse_gate_step` (`scripts/ci-local/jobs-check.sh`).** A step is answered by the record only when every one holds;
any doubt runs the step as ever, and the log says which did not hold (`not reusing the gate's result for bun-all (step_bun_rest): ...`):

- the run may reuse at all: `CI_REUSE` unset or 1 (any other value is off), no `<cache>/reuse-off` file, not hostile, not the nightly, not `--full` (every dispatch
  and the nightly are `--full`), a `local-ci` run (not `ci-part/` or `report-ci/`), and the first run of this commit on this machine:
  a log of an earlier run in `logs/` or `logs/prev/` means a rerun, which tests everything again (a red CI run is never answered by the
  gate's green: that would be a retry). It is judged from this machine's logs only: a red attempt that ran elsewhere, with these logs
  already swept, is not seen;
- the record is the gate's own file: a regular file, not a link, owned by this user, not writable by group or others, nor its folder
  nor `gate-results/`; the record and its folder changed (ctime, which no one can backdate) no later than the run's start, so the
  commit's own install and build scripts, which run after it, cannot write one; its first line is `talos-gate-result v1`, its last is
  `end`, and every key is there exactly once;
- the same step, the same command (a gate that changes its command stops being reused until the CI side is changed with it), the same
  commit (and this checkout's HEAD is it) and the same tree, which is read from git here, never from the record;
- recorded on this machine, by this user, not more than `CI_REUSE_MAX_AGE` (86400 s) ago, and not in the future;
- a time factor (`TALOS_TEST_TIME_FACTOR`) no higher than this run's: the gate's tests had budgets as tight as this run's or tighter,
  so its pass proves at least what this run would. A gate at a higher factor gave every test a longer budget and proves less, so it is
  never reused. Both pick the factor by one rule when none is set (`scripts/talos-machine.sh`): max(3 on 4 cores or fewer else 1,
  clamp(ceil(load / cores), 1, 4)), the load being the larger of the 1- and 5-minute averages, read once at the start of the gate or
  the CI job (the job prints `time factor N` and why). Equal-only would almost never reuse once the factor follows the load. Known limit: a test that waits `t(ms)` and asserts that nothing happened has a longer window at a higher factor; such windows scale with the machine's speed, so a shorter one at a lower factor is taken as the same strength. Also the same heavy slots, the same bun, and the same set of knobs with the same values: both
  ways, a knob one side has and the other lacks is a difference. Not counted: this run's and the gate's own bookkeeping
  (`REUSE_ENV_IGNORED`: the slot, the held locks, the junit folder, the tmux prefix, `TALOS_MACHINE`, bun's install paths);
- the same `CI`: the gate runs the step as `env CI=true`, as the runner does, and the record says `ci=true`. Under `CI` bun refuses a
  committed `.only` and a missing snapshot (a plain local run passes both, and biome's `noFocusedTests` is not an error here), and the
  golden rewrite is refused. A run whose `CI` is not `true` (a hand run) does not reuse.

Not compared, because the tests are meant to be hermetic against them: the rest of the environment (`PATH`, `TMPDIR`, the Claude
session variables of a builder's shell) and the versions of the tools but bun's.

**What shows it.** Each reused step prints `ci-local: reused the gate's result for bun-all (gate <id>, <time>) in place of
step_bun_rest: ...` into the job's log; the run's output prints `~ check: reused the gate's result for bun-all (gate ..., ...) in place of
...`; the job's status reads `passed on <machine> in <n>s, reused the gate's bun-all (rest+schedules; gate <id>), ...` (right after the
seconds, so the 140-character cut never takes it); `logs/timings.tsv`
has a thirteenth column, `reused=<job>:<gate step>[+...]` or `reused=-`; the job's per-test file says `# parts elsewhere:
bridge-shard-1:gate bridge-shard-2:gate` (a shard another machine ran keeps its own entry), so the check shadow compare reads the
bridge tests as not run here. A green run with a
reused step has never tested that step itself: read it with that in mind.

**Off.** `CI_REUSE=0` (or anything but 1) in the environment, or a `reuse-off` file in the cache (`touch ~/.cache/talos-ci/reuse-off`), runs everything as
before; both are read at each step, so no restart is needed. Tests: `scripts/gate-push.*.test.ts` (the record) and
`scripts/ci-local-jobs-gates.*.test.ts` (the rule, and a real `check` job).

## Inside a run

`docs/CI-AUDIT-2026-10-31.md` has the measurements behind this. A run used to be its jobs one after another: half of a
21-minute run was a job waiting for its turn, and most of the rest was two suites asleep.

1. **Setup, once:** `pnpm install` and `pnpm build`, if any job needs them. The jobs share one `node_modules` and one
   `apps/web/dist` + `apps/relay/dist`, so nothing writes to those once the jobs start. The Playwright suites get
   `SKIP_BUILD=1` and `E2E_SKIP_BUILD=1`. If setup fails, every job that needed it fails, with the reason in its log.
2. **Jobs:** `check`, `mod` and `image` start together. `desktop` then `mobile` (they share a SwiftPM cache and a build wants
   every core) wait for `check`'s quiet group (with check on Titan: for its macOS-only subset). `browser` waits for `check`
   (with check on Titan: for the subset only). Results post as they finish. One red job does not
   stop the others. A job that dies without a result is red.
3. **Inside `check`:** the quick gates (types, lint, and `pnpm notices:check`: THIRD_PARTY_NOTICES.md must match what setup's web build
   bundles), then the quiet group: the contract suite, then the bridge's
   `test/schedules/` files, `CI_SCHED_JOBS` at a time (a third of the cores, biggest file first), then Chronos's own suite
   (`bash apps/chronos/tests/run.sh`, each test file in its own process, `CI_CHRONOS_JOBS` (4) files at a time, slowest first; skipped with a line in the log where python3 is older than 3.9,
   or for a commit with no `apps/chronos`; no `CHRONOS_PR_BASE`, so its PR-range scan skips). It runs whatever the earlier two said. Then the loud group side by side: the other bridge files 4 at once, Vitest and the installer tests with a corepack pnpm. The personal-data scan
   (which only warns, ~110 s) starts with the loud group, never beside the quiet one, and is waited on before the job ends; its lines join the job log whole. A run that never reaches the loud group (a red gate or quiet suite) still runs the scan, after them. Output of the loud group goes to `<log>.<step>` while it runs and into the job log, whole, with failed steps
   last so the reason is in the tail a failed job prints. A push run stops at the first red suite (the contract suite red: the
   schedules suite and the loud group do not run; Chronos always does; the bun rest or Vitest red: the corepack variant, which runs beside them, still runs without parts, and is NOT RUN on the parts path;
   a red type check, lint or notices check: no suite), and **every suite it leaves out is a log line, `NOT RUN: <suite> (<why>)`**,
   one each (also in `<short>-<job>.notrun` beside the log, the file a report reads), in any kind of run, so a report never reads as if they had passed. The same line is written wherever a job leaves
   steps out: after a red quick gate (the gates after it, every suite and the audit, the red one named; with parts on other machines
   the parts, not step_vitest), when setup failed (every step of the job), when the suites or desktop lock is not had in time (a
   hostile run then does not go on, and never waits a second time), the part that would have run here or on another machine, check
   on Titan after a red macOS subset ("its result was not read here"), the mod job's plugin test after a red validate, the browser
   job when the browsers are not ready, the iPhone shell's Swift steps one by one after a red one, the desktop job's steps (all
   of them with no usable tmux or no lock; after a red one, `apps/desktop/scripts/ci.sh` names `guards-test.sh` with the six
   scripts it runs, `auto-update-apply-test.sh` among them), and the image job's steps after docker, the build or a check
   failed. A hostile run
   (`CI_HOSTILE=1`) goes on after a red suite and runs the later ones too (the job still fails; the type check and lint still stop
   it, they are no suite); the desktop job stops early in a hostile run too (its guards control reuses the green-tests stamp and
   would run the whole suite again, and the install steps want the app the build made). Last comes the known-vulnerability audit (`pnpm audit --prod
   --audit-level high`), which also only warns, because an advisory or a registry outage says nothing about this commit's code.
   A step that warns adds a `warning:` line to the log, a `!` line to the run's output and "with warnings" to the job's status,
   which still counts as a pass. The one-day wait before pnpm picks a new package version stays in force.
4. **The `suites` mutex:** the quiet group, the loud group and each Swift job hold one of CI's slots (the first K of the lock's
   slots, `TALOS_CI_SLOTS`, default 2: see "Heavy slots" below), so the jobs of a run overlap, up to K at once (check's loud group
   beside the desktop job, say). The quiet group holds all K, so nothing else of CI runs beside it. Two Swift jobs still never
   overlap, whichever runs they are of: each takes the desktop mutex, and no slot, around its Swift steps (the desktop
   job around `ci.sh`, the mobile job around its Swift packages and Xcode steps; its typecheck and Vitest hold a slot of their
   own). A slot inside the mutex made the desktop job wait behind check's quiet group and loud suites (809 s became 2,233 s), and the
   Swift jobs need no slot of their own: the mutex already keeps them one at a time. Gates have the slots above CI's.
   The e2e suite and the web specs don't take the mutex, so they can still sit beside another run's suites.
   **The heavy lane** (`lane_run`, `locks/heavy-lane`, since 2026-12-14): the check job and the desktop job never run at the same time on a machine. A release run that ran them together took the load to 12-17 on 18 cores and eight timing tests failed (each passed when its lane ran alone). In release, `--full` and nightly runs only (`FULL=1`, which `CI_RELEASE=1` sets; the nightly runs `--full`), `run_job` takes the lane around the whole of either job; a push, PR, quick or `--jobs` run takes no lock and overlaps them as before, so everyday CI stays fast. Within the lane, so within a run check goes first (desktop waits for its quiet group, then for the lane) and across runs whoever polls first wins; the light jobs (mod, image, nyx) never take it. It is the outermost lock a job takes and gates never take it, so it joins no cycle. A holder that is gone is taken over at once (`ci_lock_try`); a live one is waited for up to `CI_LANE_TIMEOUT` (default 4500 s), after which the job is "not tested" (a `.refused` result: an error status, never a red, and a rerun of the sha tests it again). A check that runs with its part on another machine (`CI_CHECK_PART`) holds no lane while it waits, only for a take-back; a job group that dies in a live run lets go of its hold. Cost: about 54 min end to end instead of about 40.
5. **Inside `browser`:** `pnpm test:e2e` as ever (relay, web specs, e2e suite), with the e2e suite on `ci_e2e_workers` workers: a worker is a relay, a bridge and a Chromium (about 3 cores and 6 GB), so it is the smaller of cores × 0.3 and GB ÷ 6, between 1 and 8. That is 3 on a 10-core Mac, which also runs builders (what it always ran) and 5 on 18 cores and 128 GB. Each test starts its own relay on its own port inside its worker, and the relay's auth state is per process, so workers share nothing; `E2E_WORKERS` in the environment still wins.

### The macOS-only subset and the machine's load

With `CI_TITAN_CHECK=on` check runs on Lemnos only the macOS-only subset (`step_macos_subset`: the bridge's bun files, then Vitest,
then the contract files) and folds Titan's `ci-part/check` in. The subset is this run's quiet group: **the Swift jobs and browser
wait for `quiet-done`, which check writes when the subset has ended** (pass or fail), the way they wait for the quiet group of
today's check. Before this change check wrote it at once, so the subset ran beside a Swift build and Playwright, and on 18 cores the
load average reached 40-60. bun's 20 s limit per test then fired across unrelated files (`restart-main`, `talos` "status works",
the ledger test): 7 timeouts in 4 of the 44 runs of 2026-11-20..21, 3 of them in one run (b340427), and no test is retried any more,
so each is a red main. The subset's size is not the cause: its Vitest part alone is 1,200-3,400 s of test time summed over its files, run on 7 workers
(`root-install*`, `ci-local-*`), so a smaller worker cap would only lengthen it. Not overlapping is the fix.

Cost: the desktop job starts when the subset ends (330-450 s alone) and has the cores to itself. Its own steps took about 500-700 s
before Titan took check (2026-11-14..16: 640-780 s wall) and 1,100-1,250 s with the subset beside them, so the run is expected to
finish about as before (desktop was already its longest job), with the subset itself faster. Browser's own wall time is 400-570 s,
shorter than desktop, so it ends before desktop does. The cross-run case is not covered: another run's Swift job (one at a time,
machine-wide) can still run beside this run's
subset; another run's browser tests no longer can (they take the `suites` mutex since 2026-12-05, and the subset holds every slot of it). The new load lines will show whether the subset ever needs to wait on the desktop mutex.

(`scripts/ci-subset-report.ts`, which read these runs, was removed on 2026-12-21 with the macOS subset.)

### A job can't outlive its run

A run that ends any way at all answers for itself: every status it posted pending gets an answer (a job that never reported is
closed as `error`, "cancelled or interrupted; re-run", never left pending), the scratch worktree and temp dir go, and every lock
it holds goes, including a mutex a job took inside its own subshell. The same cleanup is done by the watchdog if the run is
killed outright, by a waiter that takes a lock from a dead run, by the start of the next run, and by `ci-local.sh --reap`. The
record `runs/<nonce>` holds what that needs (`owner`, `worktree`, `tmp`, `repo`, `posted`, `posted-contexts`, `reported/`), so
no one needs the dead run's memory. `posted` lists the bare job names (`local-ci/<job>`, `report-ci/fast`), which every
`ci-local.sh` reads the same way; the contexts under another prefix (`ci-part/*`, and `report-ci/<job>` other than `fast`)
are in `posted-contexts`, which an older `ci-local.sh` never opens. It would read every row of `posted` as a bare job and
close `ci-part/vitest` as `local-ci/ci-part/vitest`, an extra `local-ci/*` status that turns the verdict red. An older reaper
removes the record with `posted-contexts` unread, so those statuses are left to the workflow's sweep (`ci-runner.sh sweep`).

Each run has a record, `~/.cache/talos-ci/runs/<nonce>`: its job process groups, worktree, container and results. Results are per
run, not per slot, so an orphan has nowhere to write that a later run reads. Four things enforce it:

- **The run's own cleanup**, for a cancel or a normal end: INT to each job group (Playwright tears its web server down on INT
  only), then TERM, then KILL.
- **Anything still working inside the worktree is killed**, whatever its process group: that is how a detached server goes. The
  match is on the working directory, never a port, because the tests run this script under a fake `HOME` with the same ports
  as real slots.
- **A watchdog** in a group of its own does the same if the run is killed outright, within a second.
- **Whoever takes a lock from a dead run stops that run first**, using its record. So a slot, a port or a mutex can't be shared
  with what a dead run left behind, even inside that second. `run` also refuses new steps once the run is gone.

Workers per suite (the web specs keep Playwright's default, 5):

| Suite      | Workers                      | Set by                          | Measured alone                                              |
| ---------- | ---------------------------- | ------------------------------- | ----------------------------------------------------------- |
| Vitest     | 4                            | `CI_WORKERS` (40% of the cores) | 9 workers 82 s · 5: 96 s · 3: 157 s                         |
| `bun test` | 4 processes                  | `CI_WORKERS`                    | 1 process 435 s · 4: 132 s                                  |
| schedules  | 6 processes (cores ÷ 3)      | `CI_SCHED_JOBS`                 | 1 process 579 s · 4: 154 s · 6: 118 s · 8: 113 s (18 cores) |
| e2e suite  | 3 on 10 cores, 5 on 18 cores | `E2E_WORKERS`                   | 1 worker 500 s · 3: 248 s · 5: 187 s                        |

Don't run these side by side to save a few minutes without many real runs behind it. `check` and `browser` used to look like
the obvious thing to overlap, and a run did take 7 minutes, but tests with short real-time waits on real child processes
failed: 3 s for a frame or a Chronos answer, 5 s for an element. Each order below was tried on real runs, on a Mac that also
had other CI runs and agents' tests on it:

| Order                                                                  | Runs | Green | What failed                                                                             |
| ---------------------------------------------------------------------- | ---- | ----- | --------------------------------------------------------------------------------------- |
| Everything at once, 5 workers each                                     | 1    | 0     | contract, iPhone pinch, Vitest wizard; load 26                                          |
| e2e then web, beside all four `check` suites                           | 3    | 1     | contract; one more failed on a long temp path of mine                                   |
| Contract first, then three suites together, beside the browser job     | 2    | 1     | `session-runner.test.ts`                                                                |
| Contract, `bun test` with capture, then Vitest, beside the browser job | 3    | 1     | `session-runner.test.ts`, two 5 s bun timeouts                                          |
| Quiet group beside e2e, then loud group beside web                     | 4    | 0     | e2e 3 s wait, `session-runner.test.ts`, iPhone image viewer, contract                   |
| One sensitive suite at a time, `browser` after `check` (now)           | 4    | 1     | iPhone `settings-home.spec.ts` deep links (05af6f1, f6a794b), Help chunk test (13a6db6) |

The `(now)` counts are only the runs of this order that I could name: three red on an iPhone browser test (05af6f1 and f6a794b
on the settings-home deep-link test, 13a6db6 on the Help chunk test; `logs/timings.tsv` has the first two with one job failed)
and one green, main b13081b1, run 41456311587 on 2026-11-02, all six jobs: browser 871 s, check 432 s, desktop 554 s, image
28 s, mobile 50 s, mod 3 s. Other runs of the same day are in `timings.tsv`; they are not counted because the file does not
say which order each one used. An earlier six-job green is described under "What the runs showed" below.

Starting a process is what gets slow on a loaded Mac: the CPU can be half idle while the load reads 20 or more. If those short
waits are ever made robust, or agents stop running suites on this Mac at the same time, overlapping `check` and `browser` is
the next 6 minutes to win: the side-by-side code (`together`, `wait_for_job`) stays for that.

A hostile or nightly run keeps its own log folder, `logs/hostile/` or `logs/nightly/` (`LOGS` in ci-local.sh, from `ci_logs_dir`):
its job logs, `prev/`, `flakes.tsv`, per-test file and `timings.tsv` never mix with the push run's of the same commit (docs/CI-MACHINES.md,
"The nightly's own contexts"). What follows about `logs/` is the push run's.

Every run ends with `ci-local: timing: waited Ns, setup Ns, jobs Ns` and adds a line to `logs/timings.tsv`: date, sha, slot,
jobs, waited, setup, jobs' wall time, failures, then each job that ran as `<job>=<wall>/<own steps>` seconds. A job's wall
time includes any wait for another job (browser waits for the whole of check), so its own steps are the wall time less that
wait; the result line says both (`✓ browser (984s: 457s of its own steps, 527s waiting for another job)`). Each step's time
is in the job log as `[step] <seconds> exit <code>: <command>`, so the next audit needs no detective work. Each job log
starts with the bun it runs (`bun: 1.4.4 (<path>)`), and the row's eleventh column is the run's bun (`bun=1.4.4`; older rows lack it),
then a twelfth, the seconds of Chronos's suite inside `check` on this machine (`chronos=118`; `chronos=-` when it did not run here, a
check taken by another machine's part included; older rows lack it).
On the runner that bun is a copy of the pinned one kept in the cache (`bun-bin/<version>/`, scripts/ci-runner.sh
`ci_bun_pinned`), never `~/.bun/bin/bun`, which an upgrade replaces in place while a run is going.

`apps/bridge/scripts/test-parallel.ts` is the `bun test` runner: one process per file, one result per file, green only if every
file exited 0 and reported at least one test. Its default test timeout is 20 s, not 5: that timeout only catches hangs, and
fired on tests that passed every assertion but ran slowly beside other files. Explicit timeouts, waits and assertions stay as
written. A file also has a wall-clock limit, 5 minutes (`--file-timeout <seconds>` or `BUN_TEST_FILE_TIMEOUT`); this is the bun runner's only: a Vitest file has just its tests' own timeouts, 30 s unless a test declares more (`scripts/root-install-v1-gate.test.ts` declares 900 s). Bun's test
timeout cannot stop a file stuck in one synchronous call, so past the limit the runner kills that file's process tree, reports
the file red and carries on; a file still alive 10 s after the kill is red as "did not die after SIGKILL" and left behind.
`--shard K/N` runs pile K of N: the files (after `--only` and `--skip`) sorted biggest first and dealt each to the lightest pile so far, the same piles on every machine, every file in exactly one (`docs/CI-MACHINES.md`). `scripts/test-parallel.test.ts` also asks `bun test` which files it would run and compares, so a file can't drop
out of CI unnoticed. `pnpm test:bun` is still the plain one.

## Before you push

The flow: work in a worktree, run the gate (below), rebase on `main`, push. Full CI then runs on the newest `main` (see
"Pushing to main" below). A conflict resolved by hand gets one check of the changed code, with no loop.

### The builder skill: `talos-build`

The rules every builder follows (worktrees, no new test by default, heavy work and group time limits, the gate, handoffs, review tiers,
what a landing note carries) are one Claude Code project skill, `.claude/skills/talos-build/SKILL.md`. A builder brief says
"load talos-build" instead of pasting them. Claude Code loads project skills from `.claude/skills/` in the folder it starts
in and each parent up to the repository root, so any builder started inside a checkout or worktree of this repository has
it, on every system:

- **macOS and Linux:** start Claude Code in the repository root (or any folder of a worktree).
- **Windows:** use WSL. Clone the repository inside the WSL file system, and start Claude Code there, in the repository root.

There is nothing to install: pulling `main` brings the newest copy. The skill's own version line and changelog say what changed.

### The gate: `scripts/gate.sh`

One gate for every machine and every builder. It **refuses** on any failure, and when it cannot run at all (no node or pnpm on
PATH, no `node_modules`, a `pnpm-lock.yaml` newer than `node_modules`, or no bun when bridge tests are needed): a gate that
cannot run is not a pass. In order, stopping at the first that fails:

1. **typecheck**: `pnpm typecheck`, the whole workspace. Every package's `typecheck` (and `typecheck:mod`) goes through
   `scripts/typecheck.mjs`, which runs **tsgo** (`@typescript/native-preview`, pinned exactly in the root `package.json`) by default and
   **tsc** when `TALOS_TYPECHECK=tsc` (the fallback: set it to get today's compiler on any machine). The two print the same diagnostics;
   tsc exits 2 on type errors and tsgo 1, and the wrapper exits 1 for either, so nothing may read the number. The nightly
   (`CI_NIGHTLY=1`, `scripts/ci-local/jobs-check.sh`) runs one more pass with `TALOS_TYPECHECK=tsc` after the suites and the audit (a red one turns the nightly red and
   never hides them), so a checker difference shows within a day. The compiler is the repo's own, `node_modules/.bin/<name>`, never one
   found on PATH; the e2e package is covered too (tsgo and tsc gave identical output on it).
2. **lint**: `biome check .`, the whole tree.
3. **personal**: `scripts/check-no-personal.sh` on the working tree, with the private list (`scripts/personal-denylist.txt`) from
   this checkout or the main checkout of the repository. When there is none it says so, and only the generic rules run.
4. **size**: the production file size budget (`scripts/size-budget.test.ts`). `docs/AGENT-GUIDE.md` past its limit, or a failed docs check in that step, refuses. A production
   file over 1,000 lines is a warning: after the step the gate prints `size: warning: <path> is <n> lines (limit 1000)` for each one (` (new)` is added to a file not on the closed list)
   (`node scripts/size-report.ts --warn`), and `--checks-only` shows the same lines. They never refuse.
5. **suites**: the tests of what changed since the base (by default the merge base with `origin/main`), uncommitted and
   untracked files included. A file in a Vitest project goes to `vitest related`, which runs the tests that import it. A bridge
   source file runs the bridge test files that import it by name; a changed bridge test file runs itself. A change to
   `packages/protocol` or `packages/testkit` runs the whole bridge suite. A shell or Python script runs the tests that name it, and any file under `kit/`, or a script anywhere, also runs the tests
   that list its folder: they scan `kit/` or `kit/scripts` with a glob, git ls-tree and the like (kit-tests, kit-pipefail,
   kit-source). Those are found by grep, so a new folder-scanning test is picked up without a list to keep. A folder counts
   when it is two or more levels deep (the file's own, or one above it); of the top-level folders only `kit`, which its tests
   read whole. Never `apps` or `scripts`, which tests name only to build paths. `--plan` prints on stderr which test was picked
   for which folder.
   A changed e2e spec (`e2e/tests/`) runs itself, and a change to what every spec runs on (the e2e harness, its config or
   package) runs them all: Playwright, one worker, Chromium. When Playwright or its Chromium isn't
   installed the gate skips the e2e specs with one `gate: e2e specs skipped` line (browser tests are not required); a probe that errors
   instead of answering refuses. A docs-only change runs no suite.
   An e2e spec that drives one source folder says so on a line of its own, `// gate-reads: <pattern>...` (the guards' line: case
   patterns, `*` matches `/`), and runs when a changed or deleted file matches it, in the e2e list only
   (`schedules.spec.ts` reads `apps/bridge/src/schedules/*`). Name a narrow folder or file, never `apps/bridge/src/*`: a wide mark runs
   the e2e specs on almost every push. The fast gate keeps these specs, under the heavy lock, and no other e2e spec.

`--full` runs every Vitest project, the whole bridge suite and every e2e spec instead of the touched ones. `--base <ref>` measures the change
against another ref. `--plan` prints the steps and the suites' files and runs nothing. `scripts/gate.test.ts` checks the
mapping.

### The fast gate: `scripts/gate.sh --fast`

The pre-push gate, with CI as the safety net: CI runs every suite on `main` after the push, and a red goes to a fixer. Push
gates waited a median 19 minutes for the heavy lock behind CI, and any bridge change ran all of the bridge suite (bun has no
`related`). `--fast` runs the four checks, `vitest related`, and of the bridge tests only:

- the changed bridge test files;
- the test files whose own quoted relative paths name a changed `apps/bridge/src` or `apps/bridge/test` file (`'../src/x.ts'`
  in an import, an export from, a dynamic import, a require or a spawned path). Direct importers only, written with the
  extension, as every bridge import is;
- the guards that read a changed file (`// gate-reads:`). A test that opens a file it does not import (a doc test, a scan of
  `apps/bridge/src`, an installer test) marks what it reads with that line, so a change to the file plans the test. The fast
  gate also plans, for a changed test file, the tests that name it (a doc test cites the titles of other tests), and the core
  installer tests (`root-install`, `install-bughunt`, `uninstall-bughunt`, `kit-update`: about a minute) for any change to
  `install.sh`, `kit/` or `scripts/`.
  Whenever the root installer's test is planned, the plan has one more step, `corepack-install`
  (`scripts/corepack-install-tests.sh`, `pnpm test:corepack-install`): `root-install`, `install-bughunt` and `uninstall-bughunt`
  again with a corepack pnpm first on `PATH`, as a Mac set up by `SETUP.md` has it (shims in a temp folder made for the run, with
  `corepack enable --install-directory`; the machine's own corepack and `PATH` are untouched, and the folder is removed). A
  harness fault that only a corepack pnpm shows reached main (KIT-8, 2026-11-16), because no CI machine has one first on `PATH`.
  No corepack fails the step ("corepack missing"); it never skips. CI's check job runs it as its own step, beside Vitest and the bun suite
  (`step_corepack_install`, left out with the install tests when `KIT_SKIP` says nothing they run changed), and the macOS-only
  subset that Lemnos runs for check on Titan ends with it.

  A release dispatch (`-f release=true`, `CI_RELEASE=1`, part of the run's settings key so a reuse never crosses it) and the nightly
  (`CI_NIGHTLY=1`) leave out our own tools' tests and all but the core of the installer's ("Test groups", above), and this corepack step.
  A release dispatch marks `local-ci/check`'s text "(release)", and
  `release-publish.sh` and `publish-public.sh` accept a commit only with that mark or a green `nightly-ci/check` on it.
  `TALOS_RACE_DENSE=1` (`race_dense` in `jobs-check.sh`) is set on check's bun test runs only under `CI_NIGHTLY=1` or `CI_HOSTILE=1` (those two are not exported to tests); the unpaced TOCTOU race in `apps/bridge/test/review-memory.test.ts` skips without it.

Its personal-data step scans this change only: the changed files as they are on disk and the messages of its commits
(`base..HEAD`), with the same rules, the private list included, so a hit refuses exactly as before. The full gate scans the
whole tree. A change to only **test files** is fast whatever folder they sit in: `*.test.ts`, `*.test.tsx`, `*.spec.ts` and
Swift files under a `Tests/` folder (regular files, still there, named by no gate-input line but `^scripts/`). The gate-inputs
rule and the keep-out list are for the code a test checks, not the test, so a `scripts/*.test.ts` or a guard's own test no
longer forces the full gate. A test helper that is not a test file (`scripts/root-install-harness.ts`,
`apps/bridge/test/helpers.ts`, a fixture) still counts as code; the protected paths and the 60-file limit apply as before. Every
fall back to the full gate adds one line to `~/.cache/talos-ci/logs/fast-fallbacks.tsv` (`TALOS_CI_CACHE`): UTC time, machine,
sha, the printed reason and the changed files that tripped it, so the keep-out list can be cut by evidence. It runs no old-client step, no e2e spec but those whose `// gate-reads:` line matches a changed file (they take the heavy lock), and of the browser specs only the **changed spec files** (`apps/web/test/**/*.spec.ts`, still there; never a feature's folder of specs or the smoke set, which CI runs), each on every Playwright project that takes it: desktop, iphone and pixel; `iphone-se` as well for `cards/permission-sheet.spec.ts` (`--plan` prints them on stderr as `web projects: <spec> -> <projects>`). A change to more than `WEB_SPECS_MAX` (40) specs is the full gate; a deleted spec runs nothing. A fast gate with such a spec **takes the heavy lock** (the light checks run first, outside it; the suites it chose run inside it) and skips the browser specs with one `gate: browser specs skipped` line when Chromium or WebKit is not installed (browser tests are not required; a probe that errors refuses); one with none **takes no heavy lock**: the bridge files run through `test-parallel.ts
--files`, 2 at a time (`GATE_FAST_JOBS`). Why direct only: `src/bridge.ts` reaches 317 of the 321 bridge source files, and 283
of the 371 bridge test files reach `bridge.ts` (through `test/helpers.ts` and four harnesses). Following imports further picks
about 283 test files for almost any source change (measured 2026-11-14), which is most of the suite.

It runs the full gate instead, and says why, for a change to: the keep-out list (`scripts/gate-fast-keepout.txt`: the protocol,
anything named for a guard, the plugin's hooks, the relay's sign-in and bug inbox, the pairing path, lock files), anything in
`scripts/gate-inputs.txt` (the push path, CI, package and tsconfig files), anything in `docs/protected-paths.txt`; a deleted
bridge file; a bridge file that is not a module (data, fixtures); anything else the bridge tests read outside the scan (the
testkit, the Mac app, `kit/`, examples); a module the bridge test preload loads; or a selection over 60 bridge test files.
The three lists are read as the base has them, so a change never takes itself off them, and one missing or empty there
runs the full gate. Paths the scan does not see (a path joined from parts, `join(dir, 'src', 'cli.ts')`) are CI's. The node
second count makes the same choice and the same list, or the gate refuses. `--plan --fast` prints `fast` or
`full-gate: <why>` first. Both counts of these rules are in `scripts/gate-fast.sh`; `scripts/gate-fast.test.ts` covers
them.

### Pushing: `scripts/gate.sh --push`

The one way builders and sessions push (`scripts/gate-push.sh`; `--push [--full] [<remote> [<branch>]]`, default origin main).
It gates with `--fast` (above), which runs the full gate by itself where it must; `--full` asks for the full gate. Never
`git push --no-verify`. It refuses with a rebase in progress or uncommitted changes, then:

1. **Takes the push lease**, `refs/locks/push` on the remote: a parentless commit with an empty tree whose message names the
   machine (`$TALOS_MACHINE`, else `hostname -s`) and when the lease runs out (10 minutes). It is taken and renewed with
   `--force-with-lease`, so two machines cannot both hold it. A lease another machine holds is waited on (every 15 s, up to
   20 minutes, saying who holds it); one that ran out is taken over. It is let go at the end, and on Ctrl-C. The lease is
   advisory: a plain push ignores it. It is not a branch, so it starts no CI run. The pre-push hook lets a `refs/locks/*` push
   through only when it is such a lease: `refs/locks/push`, an empty parentless commit whose message is exactly the lease's
   five lines (the machine name is cut to letters, digits and `._-`), so nothing else can ride on it past the personal-data
   check.
2. **Fetches, rebases and runs the gate**, then records what passed in `.git/talos-gate.pass`: the tree, the base, the plan
   and the sha256 of `gate.sh` and `pre-push.sh`. The pre-push hook trusts that stamp, and does not run the gate again, only
   for exactly that tree, base, plan and gate version, within 30 minutes. Anything else runs the gate in the hook as usual.
3. **Pushes the gated commit**, by its sha: a commit made, or a tracked file changed, while the gate ran refuses the push.
   A push rejected because the branch moved is rebased and tried again, up to 3 times; a rebase that fails stops at once.
   When the new commits are words only (under `docs/`, or a Markdown file at the top), none of them is this change's, and
   this change runs no test suite at all (tests in every project read docs from disk), **only typecheck, lint, personal,
   size and timing run again** (`gate.sh --checks-only`). That is not the full gate: it relies on CI, which runs every suite on `main`
   after the merge. Anything else, or a diff that cannot be read, runs the whole touched set again.

While the gate runs, a background loop renews the lease every 4 minutes (over exactly the one it set). If another machine
took it meanwhile, it says so and stops, and nothing of the other machine's is touched. The loop stops after the gate and on
any exit, Ctrl-C included. A lease lasts at least 10 minutes, or twice this machine's last full gate (`.git/talos-gate.time`),
up to an hour. It is advisory: what keeps `main` right is the gate and the force-with-lease on the push itself.

**An approved sha** (`gate.sh --push --approved <full sha> [--full]`, for a landing someone approved; the option stands first).
HEAD must be that sha, with no uncommitted or untracked (not ignored) files. Nothing is rebased: that sha is pushed as it is,
without tags, or nothing is. The push holds a lease on the `main` it last looked at, and `main` is fetched afterwards and
compared. It does not go with `--from`. Without the option, `--push` rebases as above and may push a sha nobody has read.

| Exit | Meaning                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------- |
| 0    | `main` is the approved sha                                                                                                |
| 1    | refused (a bad value, another HEAD, a dirty tree, the gate failed, the push was refused): nothing pushed                  |
| 6    | `main moved to X; the approval was for Y`: nothing pushed                                                                 |
| 7    | not confirmed: the sha landed and `main` has moved on since, or `main` cannot be read or is elsewhere: look before acting |

### The pre-push hook

`pnpm install` turns on a pre-push hook (`.githooks/pre-push`, `scripts/pre-push.sh`) for the repo and every worktree of it. It
fails closed; there is no warning-only mode. Run by a hook, not a doc, because agents skip steps. It does two things:

1. **The personal-data check of what is being pushed.** Every commit in the range: the files it changes, read from the commit,
   not the working tree, and its message. Commits already on the main of the remote being pushed to (`<remote>/main`) are not
   counted, so a push to a fork has not got origin's. For a merge, only the files that differ from every parent are read. So a
   value a later commit removes, an edit or a deletion on disk, or a push of another branch cannot hide it. When the hook cannot
   tell where the push starts, it reads the whole tree of the tip. Every commit is read, however many. Files go to the scanner
   in numbered folders, so two paths that differ only by case are each scanned on a disk that ignores case, and a pushed file
   named `.commit-message` cannot replace the message. The private list and the list of private documents,
   `scripts/private-docs.txt`, are gitignored and exist only in the owner's main checkout. The hook looks for them there when it
   runs in a worktree, and says so when there are none. A hit, or a missing `check-no-personal.sh`, refuses the push.
2. **The gate**, measured from where the push starts. The gate reads files on disk, so they must be the ones being pushed:
   uncommitted edits to the pushed files, or another branch checked out, refuse the push. When the hook cannot tell what the push
   contains (no `<remote>/main`, a new branch from nowhere), it runs `gate.sh --full`. Otherwise it runs the fast gate
   (`gate.sh --fast`, which falls back to the full gate where it must, and prints which gate ran and why), measured from the
   remote's old tip, or for a new branch from its merge base with `<remote>/main`. A hook takes no flags: `GATE_FULL=1 git push`
   runs the full gate, and `gate.sh --push --full` sets it for the push it makes.

Set `TALOS_MACHINE` to the machine's fleet name in its shell. The commit hook adds `Machine: <name>` to each commit.
A fleet push warns if a commit is missing its machine name and continues. Leave `TALOS_MACHINE` unset for your own commits.

**The `Verified:` trailer (observe mode).** Beside those two, `scripts/verified-trailer.sh` looks at each commit being pushed
(merges skipped, commits already on the remote's main not counted) for a `Verified:` trailer: what was driven and where the
evidence is, or `Verified: none - <reason>` (the verify skill, `.claude/skills/verify/SKILL.md`). `TALOS_VERIFIED_TRAILER` (or
`git config talos.verifiedTrailer`) is `off`, `observe` or `enforce`; the default is **observe**: one line per commit lacking it,
to stderr and to `<git common dir>/talos-verified-trailer.log` (`TALOS_VERIFIED_LOG` moves it), and it never refuses a push,
even when git errors inside the check. `enforce` refuses a push with a commit lacking it (or one that cannot be listed); it is
written and tested, and not switched on: the owner decides when.
It looks at the newest 20 commits of each pushed ref only (`TALOS_VERIFIED_MAX`), so a new branch with no remote main or a force push stays quick; it names at most 3 commits, then a count, and keeps its log to a few hundred lines.

`git push --no-verify` skips the hook; that is the owner's own override, never a builder's. `git config talos.nohooks true` keeps
it off for good; `TALOS_NO_HOOKS=1 pnpm install` is for one install. CI's scratch worktrees never install it, and neither does a
repo with hooks of its own in `.git/hooks`, because `core.hooksPath` would stop them.

## The personal-data scan

`pnpm check:personal` (`scripts/check-no-personal.sh`) looks for names, emails, chat ids and machine paths that do not belong in a
repository. It matches bytes (the C locale), whatever the caller's locale, so a Latin-1 line can't slip past. Each rule is
rewritten into bytes first: a non-ASCII letter in a case-insensitive rule matches both its cases, and `.` or a negated set
matches a whole non-ASCII character. A rule with a non-ASCII bracket set is refused (exit 2, naming its line); write those
letters as an alternation. The pre-push hook and the gate stop on a hit. Elsewhere it still warns by default: in the `check` job, in the cloud
workflow, and for `/Users/` paths in `apps/desktop/scripts/guards-test.sh`. To make those a hard stop too:

1. Run `bash scripts/check-no-personal.sh <path>` on the tree you want to check. It must exit 0. It loads the generic rules in
   `scripts/denylist.generic.txt`, plus any extra rules file named in `CHECK_EXTRA_RULES`.
2. `apps/desktop/scripts/guards-test.sh` must print no `warn` line.
3. Change the personal-data `warn_step` in `scripts/ci-local.sh` back to `run`, take `continue-on-error` off that step in
   `.github/workflows/ci.yml`, and change the `/Users/` guard in `apps/desktop/scripts/guards-test.sh` from `warn` back to `bad`.

### The personal-data watch

The private list (`scripts/personal-denylist.txt`) lives on one Mac only, so a push from any other machine passes the generic
rules alone. The watch closes that gap within minutes instead of at the next gate on that Mac.

- `scripts/check-ref-personal.sh <ref> [<base>]` checks every commit in base..ref, all parents, one at a time: the files the
  commit changed as committed, the list of its changed paths as text, and its message (not who made it: author, committer and
  tagger are not checked, the owner's ruling). A value added and removed again in one push, or inside a branch merged with
  `--no-ff`, is still found. The base defaults to the merge-base with main, or the commit's
  parent when it is already on main (so a merge brings in what it merged). `--tree <ref>` checks every file and path of one tree.
  Nothing is skipped: `node_modules`, lockfiles, PDFs and binaries are read (`check-no-personal.sh` with `CHECK_ALL_FILES=1`),
  UTF-16 text is converted first, a link is read as its link text and never followed, a name that is not UTF-8 is checked under
  a `%XX` name (so are `:`, `%` and control characters in any name, so a printed `path:line` is never cut wrong; a name part
  that escaping pushes past 200 bytes is written under a short hashed name and still shown escaped), a path that is
  absolute or has a `..` part refuses the commit (a `note:` and exit 2), and a file named like the private list is a hit by its name. The generic list alone keeps its
  old exclusions (its email and phone shapes match byte noise in images and lockfiles); the private list reads everything. A submodule entry prints a `note:` line. The files
  are copied out of git into a temp folder that is removed on exit; no worktree, index or ref is touched. The rules are the
  generic list, the private list found the way the gate finds it, and `CHECK_EXTRA_RULES`. One line per hit:
  `<sha12> <path>:<line> [<rule file> rule line N]`; a path that itself hits shows as `<path hidden #N>@<sha12>`. Exit 0 clean,
  1 hits, 2 an error.
- `scripts/personal-watch.sh --rules <main checkout>/scripts/personal-denylist.txt` fetches branches and tags every 120 s
  (`--interval`) into a bare cache clone of its own (`~/.cache/talos-personal-watch/repo`, `--home` to move it). It checks each
  new first-parent commit on main and each new or moved branch or tag (`handoff/*` included; an annotated tag's message too),
  and every ref's name as text. A hit prints one `personal-watch: HIT <kind>@<sha12> <sha12> <path>:<line> [<rule>]` line
  (`main`, `branch` or `tag`) and is appended to `hits.log`, once per ref, commit, path and line. No ref name is printed or
  stored: the state files key refs by a hash. Neither is git's own error text (it can carry the remote's address); it stays in
  `fetch.err` and `clone.err` beside the cache, readable by the owner only (the watch runs with `umask 077`).
- Failures are loud. Without the private list it refuses to start. A fetch that fails, or runs past 120 s
  (`PERSONAL_WATCH_FETCH_TIMEOUT`, killed with its whole process group), prints an `ERROR` line and runs again next pass. A main
  commit whose check fails (the `ERROR` line gives the checker's own value-free reason, never git's text) goes on an unchecked
  list: the watch moves on to later commits and tries it again every pass, saying
  so at most every 10 minutes (`PERSONAL_WATCH_ERROR_EVERY`) but always again. `--once` runs one pass (exit 0 clean, 1 a new hit,
  2 an error or a commit still unchecked).
- One watch per cache folder: a lock is taken with `mkdir`, and is stale only when its pid is gone, or when it has no pid and is
  older than 10 minutes. The first pass records the refs already there (`--scan-existing` checks them too). SIGTERM stops it
  cleanly.
- `--scan-main` checks every file and path of the current main tree once and prints the hits and a count (`main@<sha12>: 0
  hit(s)`; exit 0 only when main is clean). It works beside a running watch, on main as last fetched.
- Start it on the Mac that holds the list, from its main checkout:
  `bash scripts/personal-watch.sh --rules "$PWD/scripts/personal-denylist.txt"`, then relay its stdout (a Monitor or a
  `tail -f` of `hits.log`). Neither script prints the matched text: open the named rule line to see what it looks for.

## Several runs at once

| Setting               | Default                | Meaning                                                                                                                                                                     |
| --------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CI_SLOTS`            | 3                      | Runs that may go at once. Extra runs queue.                                                                                                                                 |
| `CI_MAX_LOAD`         | 14                     | A new run waits while the 5-minute load average is above this. `0` turns the check off.                                                                                     |
| `CI_LOCK_TIMEOUT`     | 3600                   | Seconds a run waits for a slot (or a job waits for a mutex) before giving up.                                                                                               |
| `TALOS_CI_PW_PORT`    | 4873                   | Slot 1's Playwright port; slot N uses this + 10·(N−1). Not usable by hand, see below.                                                                                       |
| `TALOS_CI_IMAGE_PORT` | 18080                  | Slot 1's image-test port base; slot N uses this + 100·(N−1).                                                                                                                |
| `TALOS_CI_CACHE`      | `~/.cache/talos-ci`    | Locks, logs and caches. A different one gives a separate set of slots, to try a change to this script beside real runs. The script unsets these three before any test runs. |
| `CI_WORKERS`          | 4                      | Workers per big suite, see above.                                                                                                                                           |
| `CI_REPO`             | from `gh repo view`    | `owner/name` to post statuses to; set, `gh repo view` is not called. The runner sets it.                                                                                    |
| `CI_STATUS_WHERE`     | the machine's own name | What a status says it ran on ("passed on ci-runner in 41s"); see "Reading statuses from two machines".                                                                      |
| `CI_STATUS_URL`       | none                   | Link on every status (`target_url`). The runner sets it to its workflow run.                                                                                                |
| `CI_SHA_FILE`         | none                   | The commit actually tested is written here once the run has its slot.                                                                                                       |
| `CI_WT_BASE`          | `$TMPDIR`              | Where scratch worktrees go. The runner sets it to its cache, because `$TMPDIR` there is wiped between jobs.                                                                 |
| `CI_SLEEP_GUARD`      | off                    | `1` fails a job the Mac slept through instead of warning (below).                                                                                                           |

Two runs at once is the normal case now; the third slot is rarely used (`docs/CI-AUDIT-2026-10-31.md`), and `CI_MAX_LOAD`
holds it back on a busy machine, which is what you want: two runs at once already use the 10 cores.

Each run holds one slot, `~/.cache/talos-ci/locks/slot-N`, and gets its own:

- scratch worktree (your checkout is never touched) and temp dir (`~/.cache/talos-ci/tmp/talos-ci-sN`, emptied at the
  start and removed at the end; every job runs with `TMPDIR` pointing at it, `check` and `browser` at a folder of their
  own inside it). It is under `$HOME`, like the slot's lock,
  and never under the shared `$TMPDIR`: a run with another `HOME` (the tests run this script with a fake one, in any
  checkout) has other locks, so it must not be able to name this directory;
- Playwright port `PW_PORT` for the web specs' `vite preview` server (`pnpm test:e2e` in `apps/web`, PR #49): 4873, 4883,
  4893, …;
- image-test host port, in a range of its own (slot N: 18080 + 100·(N−1) + 0..99), container name
  `talos-ci-sN-<sha>-<pid>` and image tag `talos-relay:ci-<sha>-sN`;
- npm cache for the throwaway Claude Code CLI in the mod job (`~/.cache/talos-ci/npm-sN`).

Everything else that listens already picks a free port: the e2e suite (`e2e/`), the relay specs and the Vitest fakes use
port 0.

Some steps use something there is only one of per Mac. Those hold a mutex, `~/.cache/talos-ci/locks/mutex-<name>`, for
that step only, and the rest of the run goes on in parallel:

| Mutex                | Step                                 | Why it can't be split                       |
| -------------------- | ------------------------------------ | ------------------------------------------- |
| `desktop`            | all of `apps/desktop/scripts/ci.sh`  | shared SwiftPM scratch + cache, GUI session |
| `playwright-install` | `playwright install chromium webkit` | one shared browser download folder          |
| `docker`             | starting Docker (its colima profile) | one Docker VM                               |

The `playwright-install` step is skipped when `playwright install --dry-run chromium webkit` names build folders that all hold
`INSTALLATION_COMPLETE` (no mutex, no wait). Otherwise it runs with `PLAYWRIGHT_SKIP_BROWSER_GC=1` and a group time limit,
`CI_PW_INSTALL_LIMIT` (300 s), and a `__dirlock` older than that with no install running is cleared first. The cleanup is off
because it reads the `browsers.json` of every project listed in `ms-playwright/.links`, and a link into `~/Desktop` made that
read hang in the kernel (0% CPU, no output) for 20-30 minutes, twice. Unused browser builds are no longer deleted: remove one by hand.

### The heavy lock and its guard

The `suites` mutex is also the machine's heavy-work lock for everything outside a CI run: `scripts/heavy-lock.sh run
<name> -- <cmd>` queues the gate's suites, the desktop Swift suites, stress loops and evals on it (`heavy-lock.sh status`
shows each slot's holder and the queue, in the order it goes, each waiter with its kind). It is **N slots wide**, so N heavy
holds run at once. Who goes next, with one slot: CI's suites first (a ci-local
slot's ticket, kind `ci`), then everything else, first come first served within each; with more, CI has its own slot ("Heavy
slots" below) and the rest go in turn in theirs; a holder is never stopped for anyone. A
push gate (the gate `gate-push.sh` runs; kind `push`) and a builder's own `heavy-lock.sh run` (a whole suite, `cpu-burn.sh`, a
stress loop; kind `run`) go in their own line, and with two slots or more the turn rule below puts a waiting gate before a waiting
CI run (until that run is starved); for the desktop mutex CI still goes first. The one ticket that goes before CI at once, even a starved run, is
a `jump` ticket: a checked `gate.sh --push --red-main` gate.

A gate's wait behind CI is bounded: CI comes from pushes (to `main`, PRs), reruns and the nightly, a waiting gate goes before a
waiting CI run, and only a run that holds the machine, or one that has waited behind 2 gates or 30 minutes, makes it wait. `HEAVY_LOCK_TIMEOUT`
(default 3600 s) caps a wait for anything but a push: the waiter then refuses, saying it could not get the heavy lock (exit
75). **A push gate (`HEAVY_LOCK_PUSH`, set by `gate-push.sh`) waits up to 14400 s (four hours)** and keeps its place in the queue: a
push that waited behind a long queue and then timed out at an hour threw away its gate and its rebase. An explicit `HEAVY_LOCK_TIMEOUT`
still applies to it, and an explicit `0` means no limit for anyone. During a changeover a waiter on the old lock code may still let a late push gate go first. (A
plain 30-minute cap that let a waiting push gate go before CI was removed once: four late gates in a row left `main` with no verdict
for 2 h. The turn's cap counts gates as well as minutes, so that cannot happen again: see the starvation cap below.) A ticket is CI only by its kind line, which ci-local writes; a `heavy-lock.sh run` named `slot 1` is not CI. The one other writer is `heavy-lock.sh ci <name> -- <cmd>`, for a heavy step of a workflow job on a CI runner (`ci.yml`, `web-bundle.yml`'s specs): it holds one of CI's slots 1..K as a CI job does, never a gate's slot and never a new one, and its name starts `ci-step `. For the turns it is a CI run: while it holds, `ci_turn_holders` lists it and a gate waits; before it takes its slot it asks as a new CI run does (`ci_turn_ci_enter`: it waits while a gate holds and behind the gates queued before it, unless starved). While it waits for that turn its ticket is set aside (`.part`), as a yielding job's is, so it never holds up a run's quiet group. Only that word sets it (`CI_MUTEX_AS_CI`, cleared when `heavy-lock.sh` starts, so an exported copy changes nothing).

**Heavy slots.** The number of slots is `TALOS_HEAVY_SLOTS` in the environment, else the first line of
`~/.cache/talos-ci/heavy-slots` (or `$TALOS_CI_CACHE/heavy-slots`), else **4**; `1` is the one-lock behaviour exactly, and 8 is
the most. The file is machine-local, so changing the number needs no code change and no restart: a waiter reads it on each
look (a holder keeps the slot it has). **The first K slots are CI's** (`TALOS_CI_SLOTS`, else the first line of `~/.cache/talos-ci/ci-slots`, else **2**, never more
than N - 1). Slot 1 **is** `locks/mutex-suites`. A ci-local job takes one of slots 1..K and no other, so **CI never waits behind a
gate** for a slot (a gate runs 30 to 60 minutes, and "CI first" only orders who waits: it cannot take the lock from a gate already running;
on 2026-11-16 CI's waits for the lock averaged 1,039 s), and the jobs of one run **overlap**, up to K at once: they used to take
the one slot after another (a job once waited 1,629 s at a load of 4 to 7 on 18 cores). Each CI hold has its slot's own
`PW_PORT` (4973 + 10 * (slot - 1), `TALOS_CI_HOLD_PW_PORT` moves it: a range of its own, never the builders' 4173 and up nor the
run slots' 4873 and up), tmux socket prefix and `TALOS_HEAVY_SLOT`, as a gate's slot does (its temp folder is its job's own,
`job_tmp`), and the environment is put back when it ends. A gate, a loop or an eval (`heavy-lock.sh run`) takes slots K+1..N (`locks/mutex-suites-<k>`),
the first free one. By default that is CI's two and two for builders, so at most two gates run beside CI (while a run is active
the cap is two whatever N is). Each class has its own line: CI's jobs in turn (slots 1..K), the gates in turn (a checked
`--red-main` jump first, then first come first served), and a waiter of one class never holds back the other. **A push run goes before a scheduled run** (the nightly, the hostile nightly: `CI_NIGHTLY=1`, `CI_HOSTILE=1`, "sched" on line 7 of the ticket): within CI's line its tickets go after every other CI ticket, it does not take a free run slot or a free heavy slot while a push run's is queued (the free-slot grace does not apply to it), and a scheduled quiet group that holds one slot lets it go when a push run's comes ahead. A scheduled step that already runs is never stopped. **A scheduled run starts only on an empty queue:** no gate holds or waits (the turn rule: a gate that waits goes before it, and a scheduled run is never starved), no push run waits for a run slot, and no push run holds one (`ci_sched_yield`; a run that waits only for a part does not hold, and another scheduled run does not count: the nightly and the hostile nightly may overlap, as before). Before, it waited only for a push run that was queued. Its wait at the run slots is capped as the wait for a gate is: after `CI_TURN_MAX_S` (3000 s) it goes ahead, said in its log ("went ahead of a busy queue after N min"), and the wait for its turn has the same cap (it then runs beside the gate, with the alert). A scheduled run marks its run slot (`locks/slot-N/sched`) so that no other scheduled run reads it as a push run. A scheduled run never makes a gate wait (`ci_turn_ahead` leaves its ticket out): the scheduled run waits for every gate that is queued, so a gate that waited for it would close a cycle. **During the changeover** a checkout whose scripts are older (no "sched" on its tickets) can still put a push run's quiet group and a newer scheduled run's ticket in each other's way; the lock timeout bounds that wait, and it ends as worktrees rebase. With **one slot** everyone shares it, CI first, as it always did. A dead holder in any slot is taken over
like slot 1's. **During the rollout** a checkout whose scripts are older still runs its gate in `mutex-suites`, i.e. slot 1,
and CI waits for it as before; that goes away as worktrees rebase. **CI's quiet group** (the contract and schedules suites, which give a real bridge and the real Chronos CLI 3 s to answer and
failed beside anything else) **holds all K of CI's slots** (`ci_mutex_all`: it takes the slots as it finds them free, but only
while it is first in line among CI, never through the free-slot grace, or two runs' quiet groups could hold one slot each and wait
for each other's until the timeout; it runs when it has them all), so no other CI job runs beside it, and **no new gate hold starts while it runs** (a gate that waits keeps its place; gates that run already
finish); its end is a row in `~/.cache/talos-ci/logs/quiet-group.tsv` (UTC time, commit, pass or fail, seconds, files that failed
and passed on retry, gate slots busy at its start and at its end), to read what the gates cost it. `TALOS_HEAVY_SLOTS=1` in one
process's environment, while the machine's file or the default says 4, puts that process in CI's slot 1 and out of the rule: it
shares the slot with CI, the old way. The desktop mutex (`heavy-lock.sh desktop`, `locks/mutex-desktop`) stays one:
Swift desktop suites never run two at a time. No gate holds it (`gate.sh` runs no Swift suite); a builder's own
`apps/desktop/scripts/test.sh` or `ci.sh` does, for as long as it runs, and CI's desktop job waits behind that, CI first among
the waiters. Titan's shared flock (`CI_SHARED_LOCK`) still serialises across the distros; set
`TALOS_HEAVY_SLOTS=1` there.

**Gate and CI take turns (one Mac).** The slots above keep CI's holds and a gate's apart, but the two ran at the same time on
purpose, and CI's runs do more than hold a slot (install, build, the e2e and web specs, the image job take no slot), so a run that
started in the middle of a gate pushed the load to 40 to 60 and failed the gate's timing-sensitive tests. Now, with two slots or more,
**a gate's hold (anything `heavy-lock.sh run`: the gate's suites, a loop, an eval) and an admitted CI run never overlap**. Two
classes take turns: _CI_ is a whole `ci-local.sh` run, from the moment it has a run slot (`locks/slot-N`) to the end of its cleanup;
_gate_ is a hold of one of the gate slots (K+1..N). Nobody is stopped: a class that is on waits for the other to finish what it has.

- **Desktop Swift holds take the gates' turn.** `heavy-lock.sh desktop` (and so `apps/desktop/scripts/test.sh`, which re-executes itself
  under it, and the gate's `swift_build`, which holds it once for the build and the tests together) is a gate-class hold of the turn
  when CI is not the caller: it asks as a gate's `run` hold does (`ci_mutex`, under `mutex-turn`, with a ticket in
  `locks.queue/desktop`), waits while a CI run holds the machine, and for its whole hold (the holder's `what` starts "desktop-hold ")
  a new CI run waits for it, with the same order as for gates: a waiting desktop hold goes before a waiting CI run until that run is
  starved (`ci_turn_ahead`, `ci_yield_wanted`). A wait ends at HEAVY_LOCK_TIMEOUT with exit 75. A CI job (`TALOS_CI_SLOT_RUN=1`) and a
  run inside any suites holder take no turn (they have theirs), so CI never waits on itself. With one heavy slot the turns are off.
- **Who may start.** A new CI run (before `ci_acquire_slot` takes a run slot) and a new gate hold (before `ci_mutex` takes a gate
  slot) each ask `ci_turn_check`, which holds a short lock (`locks/mutex-turn`, taken with `ci_lock_try`, a dead holder is taken over
  as any lock) while it looks and while the caller takes its slot, so the look and the take are one step. The answer is no while a
  living holder of the other class exists (a run slot, or a gate slot), and no while a waiter of the other class that goes first is
  queued (a CI run waits in `locks.queue/admit`, a gate in `locks.queue/suites` as before).
- **Gates go before queued CI (the starvation cap).** A waiting gate goes before a waiting CI run, whichever came first: most of a push's
  lock wait used to be a gate queued behind the previous push's CI run. So a CI run waits for every gate that is queued, and a gate waits
  only for the CI runs that hold the machine and for a CI run that is **starved**: one that has waited behind `CI_TURN_PASS_MAX` gates
  (default **2**) or for `CI_TURN_PASS_MAX_S` seconds (default **1800**), whichever comes first. A starved run goes next: no gate that waits
  goes before it, and the gates that come later wait for it; the gates that already hold are never stopped, so it starts when they have
  ended. A gate is a pass for every CI run queued when it takes its gate slot (one line of the time in `locks.queue/gate-passes`, written
  under the turn lock, emptied when no CI run is queued); two gates that run side by side are two passes. The time is the CI run's
  place in the queue (the time in its ticket's name). A `jump` gate (a checked `--red-main` gate) goes before every CI run, starved or
  not. A scheduled run (below) is never starved and never makes a gate wait. A run that holds goes on whatever waits. The two caps are
  the CI run's own: it writes them on line 7 of its ticket (`caps N S`, from its `CI_TURN_PASS_MAX` and `CI_TURN_PASS_MAX_S`), and the
  gates and the run read them there, so everybody reads the same order; `0` makes a run starved at once, i.e. CI before waiting gates.
  **Limits, accepted:** a starved run that cannot start yet (it waits for a free run slot, or for `CI_MAX_LOAD`) still holds the gates
  back until it starts or gives up at `CI_LOCK_TIMEOUT`; and a gate that the guard keeps refusing (`heavy-guard.sh`, "not now") is still a
  queued gate, so a CI run waits for it up to its cap (30 min). **During the changeover:** a gate of the older code (no `turn2` on line 7
  of its ticket) records no passes and still waits for CI queued before it; so a CI run waits for such a gate only if it queued before
  the run, and the older code's gate that queued later waits for the run, as it always did (otherwise each would wait for the other
  until a cap). `heavy-lock.sh status` marks a starved run "starved: goes next". The tests inject the clock
  (`CI_TURN_NOW`, seconds).
- **What is never held up.** A run already admitted goes on whatever waits: a hold it has begun, its steps, its cleanup
  (stopping it for a waiting gate would throw away its verdict, and holding its inner holds back would deadlock). The one thing it may do is
  **yield between holds** (next bullet): it takes no new hold while a gate waits, never cutting one short. Nested calls
  (`TALOS_CI_NESTED`, a run inside a holder) pass straight through, as they do for the locks.
- **Bounded, and said.** A waiter's line names who it waits for (the runs or gates that hold the machine, with pid, what and
  since when, or the waiters that go first) and is said again every five minutes with the time so far. A gate's wait counts in its
  `HEAVY_LOCK_TIMEOUT` (a push gate four hours) and ends in exit 75 as any lock wait: a gate fails closed. A CI run **fails open**:
  after `CI_TURN_MAX_S` (3000 s) it goes ahead beside the gate, with a loud line in its log and an alert ("ran beside a gate after N
  min"), because an untested main commit is worse than a noisy run; its waits for a run slot keep `CI_LOCK_TIMEOUT`, which does not run while it waits for its turn. The runner's run step
  has 130 minutes: keep `CI_TURN_MAX_S` plus a normal run well inside it, and the line "ran beside a gate" is said when the run's slot is
  taken, not before. A run that waits for load (`CI_MAX_LOAD`) keeps its place in the queue, so its wait counts toward its starvation
  cap (above) until it runs or gives up at `CI_LOCK_TIMEOUT`; a run counts from the moment it holds a run slot, including an idle wait for another run of the
  same commit. After `TALOS_TURN_ALERT_S` (1200 s) of waiting ONE alert file goes to `alerts/` (what waits, for whom, how long). Each
  wait of 1 s or more is a row of `logs/lock-waits.tsv` (kind `turn`), and `heavy-lock.sh status` shows who holds the machine and who waits.
- **A run that waits only for a part.** When check or browser waits for a part on another machine (`CI_CHECK_PART`,
  `CI_BROWSER_E2E_PART`, or check's parts on other machines), no heavy step of that job is going, and a waiting gate may go. The fold
  loops mark it (`ci_fold_wait`: `runs/<nonce>/results/folding-<job>`, with the run's jobs listed in `runs/<nonce>/jobs`); a run is idle, and
  does not hold the turn, while **every** job of it that has not ended carries the mark (a job that has not started, or runs a heavy step, makes the run
  hold as before). When the part answers, what follows is light and the mark is simply cleared; when the part is taken back (its job
  ended with no answer, or `CI_CHECK_WAIT` / `CI_BROWSER_E2E_WAIT` ran out, or a late shard part) the job first takes the turn again
  (`ci_fold_resume`: under the turn lock it clears the mark at once, so gates that come later wait behind this run, and then it waits,
  saying so, for the gates that hold the machine now; nothing is stopped); past `CI_TURN_MAX_S` it goes ahead beside the gate, loudly, with an
  alert ("resumed beside a gate"). A run started inside a holder (a gate's hold) only clears the mark. `heavy-lock.sh status` lists such runs as
  "CI runs waiting only for a part". The wait of a part is a whole job's only when every other job of the run has ended or waits too (browser
  waits for check, desktop for check's quiet group): in a run with other work going the run holds as before, so this helps most with check
  or browser alone waiting for Titan, and little with the 120 s look at check's shard parts. A gate that went while a run was idle, and still
  holds when the part is taken back, delays that take-back by its remaining hold: never an overlap, short of `CI_TURN_MAX_S`.
- **A run yields to a waiting gate between holds.** A CI run holds its run slot from its start to its end (35 to 60 minutes), so a gate used to
  wait for the whole run, though the run takes the heavy lock only in pieces. Now a CI job that is about to ask for a slot of the suites mutex
  or for the desktop mutex (`ci_mutex`, kind ci, holding nothing: `TALOS_HELD_LOCKS` empty) first asks `ci_yield` (turn.sh). When a gate waits
  in `locks.queue/suites`, or holds a gate slot, the job takes no slot (an exclusive group's partly taken slots go back), marks itself idle as a fold
  wait does (the same `results/folding-<job>`, with the run's first-yield time and caps in it) and asks again each poll; its ticket keeps its
  place in the queue, and its lock timeout does not run meanwhile. A job that waits for another job (`wait_for_job`) and the second job
  of a group that has not begun (desktop then mobile) are marked idle the same way, so the run is idle, and the gate may go, as soon as
  every job that has not ended is between holds or waiting: **a gate waits for the holds that are on, at most one CI job's step group,
  never for the rest of the run.** The boundary is the whole hold: a hold, and so check's quiet group (the exclusive hold), is never
  left in the middle, a job never runs half-locked, and a yield only delays the start of a hold, so every job's result is what it would be without it.
  The work a job does outside a hold (check's typecheck and lint, the image job) is not a boundary: a gate that comes then waits for it.
  **The caps are the starved run's, once per run:** after `CI_TURN_PASS_MAX` gates (2, a line each in `results/yield-passes`, written by
  `ci_turn_pass`) have passed the run while it yielded, or `CI_TURN_PASS_MAX_S` seconds (1800) after its first yield (`results/yield-since`),
  its marks stop counting: the run holds the turn again, the gates that wait are behind it, and each job goes on after the gates that hold
  now (`ci_fold_resume`: waits, saying so, kills nobody, and past `CI_TURN_MAX_S` goes ahead beside the gate, loudly). A cap of `0` never
  yields. A mark not touched for 5 minutes (its job died) counts for nothing. The switch below turns it off, and a run started inside a holder never yields.
  A gate that waits for a **starved queued CI run** (`ci_turn_ahead`) is no reason to yield (the run it waits for is queued for a run slot this run holds: a
  cycle), and while a job yields its queue ticket is set aside as `<ticket>.part` (same name, so its place in line stays; `ci_queue_order` skips it), so it
  never holds up another run's exclusive group, which takes slots only when first in line.
  **Limits, accepted:** a gate that the guard keeps refusing is still a waiting gate, so a run can idle for it up to its time cap;
  and the cap is per run, so a run that has been passed by two gates gives way to no more until it ends.
- **A holder that is gone.** A run slot or a gate slot whose owner process is gone counts for nothing (the same check every lock
  makes): a crashed gate never holds CI back, nor a crashed run a gate.
- **Off switch.** `CI_TURN=0` in the environment or a `turn-off` file in the cache gives the old behaviour (read on every look, by a CI run that already waits too).
  With one heavy slot everyone already shares it, so none of this applies. A copy of the scripts from before this change
  (a worktree not yet rebased) does not look; it still sees the run slots and gate slots, so a new gate waits for its CI, but an
  old gate or an old CI run may still start beside the other, as before, until it has the new scripts.
- **Not covered.** The gate's light steps (typecheck, lint, personal, size), which run outside the heavy lock, and the desktop
  mutex (a builder's own Swift suite): both stay as they are.

Each slot's command is given its own copies of everything the suites share, all from `TALOS_HEAVY_SLOT=<k>`:

| What                     | Slot k                                                                                       | Where it is used                           |
| ------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `PW_PORT`                | 4173 + 10 * (k - 1) (`TALOS_HEAVY_PW_PORT` moves the base)                                   | the web specs' `vite preview` server       |
| `TALOS_TEST_TMUX_PREFIX` | `talos-test-s<k>`; every tmux `-L` a test makes starts with it; never `talos`                | the bridge tests that run a real tmux      |
| `TMPDIR`                 | `<cache>/tmp/talos-hv-s<k>` (`TALOS_HEAVY_TMP` moves the base), with more than one slot only | every `mkdtemp`, the run folders, hub.sock |

Playwright starts its web server in a process group of its own, so killing a stopped holder's group does not reach it, and an
orphan keeps the slot's port. A stopped holder is therefore asked to stop with INT first (what Playwright tears its server down
on), then TERM, then KILL; and a hold stops an orphaned `vite preview` on its slot's port, at its start and at its end. The tree is `sh -c "vite build
&& pnpm exec vite preview"`, then pnpm, then node, and when the run goes only that shell (the group's leader) is re-parented to pid 1,
so an orphan is told by its **group's leader** (gone, or with pid 1 for parent), and only when its command is `vite preview` with
`--port <the slot's port>` whole and its working folder is in a Talos checkout (this repository's worktrees): another project's
preview is never stopped. A server whose run lives (a run by hand on 4173) is never touched: the hold says on stderr who has the port, and the
gate's web specs step refuses, naming the pid, instead of a spec failing on a port that is taken.

The folder is emptied when the hold starts and removed when it ends (or by the waiter that takes the slot from a dead holder).
CI's own slots keep their own ports (`ci_slot_env`: 4873 and up) and `talos-ci-s<n>` folders, which a heavy slot never uses, and a
CI run's suites keep CI's (a ci-local job gets none of this). The first gate slot is 2, so a gate's preview port is 4183 and up;
with one slot it is 4173, the port a plain run uses, and `TMPDIR` is untouched. The relay, bridge hub and e2e harness servers bind port 0 and have no fixed port. Check pty headroom before raising
`TALOS_HEAVY_SLOTS`: `sysctl kern.tty.ptmx_max` (511 here) against the peak one gate uses (`ls /dev/ttys* | wc -l` while it runs).

A waiter that is not first in line still takes the lock once it has sat free, with no living holder, for `CI_DEFER_GRACE`
seconds (default 15): a waiter running other lock code (main's old first come first served during a changeover, or a branch's
gate) can then never leave the lock free with both waiting. Every wait of 1 s or more is a row in
`~/.cache/talos-ci/logs/lock-waits.tsv` (UTC time, lock, what, seconds, `got` or `timed out`, kind: `ci`, `push` or `run`).
A landed push adds one more row, kind `pushed` (lock `push`; what: `pushed <sha> requeues=N races=M gate=<folder> bases=<the base each
full gate ran on>`; seconds: all its full gates, lock wait included). `node scripts/push-latency.ts` reads them with the gates' own
rows and prints, for each of the last pushes, the lock wait, the gate's own run and the re-gates as three numbers (pushes from
before the row get an inferred gate time, an upper bound, and `n/r` re-gates).

To see how long the last five reviewed PRs took to reach burn, fetch burn into `origin/burn` and run
`node scripts/push-latency.ts --review` with GitHub CLI signed in. Use `--last 10` to see ten.
Queue runs from opening the PR until the first check starts on the landed revision, or until the matching LAND verdict if no check ran.
Checks run until the last completed check or matching LAND review. Land runs from there to the landing commit on burn.
A negative land time means the verdict was posted after the commit. Total covers the
whole interval, even when GitHub has no check times. Skipped jobs do not count.

**One heavy lock across WSL distros (Titan).** Titan's Ubuntu (gates, the whole-suite runs other machines ask for) and talos-ci
(the runner) share one VM but each has its own `~/.cache/talos-ci` and its own PID namespace, so neither side's mutex can see
the other's holder. `CI_SHARED_LOCK=/mnt/wsl/talos-ci-suites.lock` (`/mnt/wsl` is one tmpfs for every distro), set in the
runner's `.env` and in the gate's environment, adds a kernel flock on that file around the `suites` mutex's command, so a heavy
run on one side waits for the other. The kernel frees it with its holder; the command runs without the lock's fd, so a server a
test leaves behind never keeps it; a holder's descendants (`TALOS_SHARED_LOCK_HELD`) pass straight through. Titan's
`browser-e2e` part and the browser job (Titan's `browser-titan` included) take the `suites` mutex around their tests for this: setup, the wait for `check`, the browser install and the fold of a part are outside it. The browser job's lock not had in time runs no test and is `not tested: RUNNER:` (an `error` with `browser.refused` and NOT RUN lines, which `ci-runner.sh redispatch` asks for again, within `CI_REDISPATCH_MAX`), never a red or a green, and its log says `browser: lock wait Ns`. Unset (every other machine): nothing changes.
On Titan, every heavy run in Ubuntu starts from a shell that sourced `~/Talos/gate/wsl-env.sh`, which sets `CI_SHARED_LOCK`. That covers a gate, a push, and a landing's own typecheck or test run (`~/Talos/gate/bin/titan-heavy <name> -- <cmd>` wraps `heavy-lock.sh run`). A bare `bun test` or `vitest` there runs beside a CI job: on 2026-12-05 that turned main's `browser-titan` run red with timeouts.

Load testing (N runs under a CPU burner, for flake hunting) goes through `scripts/cpu-burn.sh [--cores N] [--seconds S] --
<cmd>` and nothing else: it takes the heavy lock itself (or refuses with exit 75 and never burns), caps the run at 600 s,
and stops every burner on its way out; each burner also stops itself 3 s after the limit, so a KILL of the script leaves none spinning. A burner started by hand outside the lock saturates a CI run beside it.

Before a heavy job takes the lock, `scripts/heavy-guard.sh` may hold it back for memory, load or a booked window. **It is
off until a machine turns it on**: with no `~/.cache/talos-ci/guard/guard.env` (or `TALOS_CI_CACHE/guard/guard.env`) it
answers go without looking at anything, and each check is off until its own setting exists:

| Setting                    | Turns on                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `HEAVY_GUARD_MIN_FREE_PCT` | the memory floor: not now when free memory is below this percentage (40 suits a 32 GB Mac)  |
| `HEAVY_GUARD_MAX_LOAD`     | the load limit on the 1-minute load. No default, and only for machines that are not runners |
| `HEAVY_GUARD_BOOKINGS=1`   | booked windows (`book`)                                                                     |

`heavy-guard.sh init --min-free-pct 40 --bookings` writes guard.env (KEY=value lines, read without being run);
`heavy-guard.sh off --yes` removes it; `HEAVY_GUARD_OFF=1` switches it off for one call. The environment wins over
guard.env. Three ways to use it:

1. **The hook.** `heavy-lock.sh` calls it with the job's name before the job starts (`TALOS_HEAVY_GUARD` names another
   guard; ci-local's lock tells it which cache the lock lives in). **One argument is always a job name**, whatever the
   word, except `status`, `--help` and `-h`: a job called `off` or `init` is checked like any other job and changes
   nothing, which is why turning the guard off takes `off --yes` and `init` takes at least one flag. The name is data
   only, cut to 80 characters with control characters removed. Exit 0 is go; exit 75 is not now: the job keeps its place
   in the queue, does not hold the lock, prints the guard's one-line reason ("not now: memory is tight (31% free, needs
   40%)") and asks again. The memory floor always applies. The load limit never refuses the lock's own work: it is not
   checked while the lock is held, nor for `HEAVY_GUARD_LOAD_SETTLE_S` seconds (300) after the lock last changed hands
   (one CI run takes it several times in a row, and the load between two holds is still its own), so it only decides
   whether a new job may start on a lock that has been idle a while. **A load limit is for machines that are not CI
   runners**: a runner's own runs sit far above any per-core number. On a machine whose heavy jobs start less than the
   settle time apart, the load limit never applies at all. `status` says whether it is live right now or skipped, and why.
2. **`ask` for work that is not a Talos job** (a local model, a video encode): `heavy-guard.sh ask <gb> [who]` answers 0
   when free memory after taking `<gb>` GB stays at or above the floor, the load is under the limit and nobody else has
   booked now.
3. **`book` for a window**: `heavy-guard.sh book <who> 14:00 16:00 model eval` (or `YYYY-MM-DDTHH:MM`) holds every other
   heavy job back in that window; a job or an `ask` under the booker's own name still runs. A window is at most 12 hours,
   starts at most 48 hours ahead and never overlaps someone else's; one name holds at most 12 hours in all, and the file
   at most 20 bookings. `unbook <who> [<from>]` removes a booking; `unbook --all --yes` removes the file and its lock
   without taking the lock, so it works whatever state they are in. Bookings live in `guard/bookings.tsv` beside the
   lock, never in the repo; a row `book` could not have written (hand-edited, damaged) is ignored, and so is any row that
   starts more than 48 hours after the file was last written, or past its first 20 rows. So a file stops holding jobs back
   at most 60 hours after its last write, whatever it holds. `who` is whatever the caller says; this is a courtesy queue
   between cooperating sessions, not access control.

`heavy-guard.sh status` shows memory, load, swap, the bookings, the lock's holder and queue, the last refusal and why, and
possible strays: heavy-looking processes (tests, builds, local models) older than `HEAVY_GUARD_STRAY_MIN` minutes (30) that
are not the lock holder's, never the live `tmux -L talos` server. It prints the first 100 characters of each stray's command
line, which can include its arguments. **The guard lists and refuses; it never stops, signals or reprioritises anyone's
process.** Stopping a job is its owner's act, by pid; the one signal the guard sends goes to its own probe when that probe
outlives its deadline (3 s each, the whole hook within about 5 s; status 5 s each, 15 s in all). A probe, setting or file it
cannot read, or a probe that runs out of time, switches that check off, so a broken guard never blocks: it can only say not
now from a number it actually read. The probe overrides its tests use (`HEAVY_GUARD_FREE_PCT`, `HEAVY_GUARD_NOW` and the
like) count only with `HEAVY_GUARD_TEST=1`, and `status` marks each reading they supply.

### The window-opening desktop tests

About 270 desktop tests open real windows (`apps/desktop/Tests/TalosDesktopGuiTests`) and run only with `TALOS_GUI_TESTS=1` in a
logged-in session. The runner does not set it, so they are not in the default run. Set it and `ci.sh` runs each suite in its own
process through `apps/desktop/scripts/gui-tests.sh`, which fails a process that exits 0 without printing Swift Testing's summary
(AppKit has ended a whole test process early that way) and one that matched no tests. `gui-tests-test.sh` checks that gate in every
run, with a stand-in runner and no windows.

## Pieces for the split over machines (docs/CI-MACHINES.md, phase A)

`ci-local.sh` now has the pieces `docs/CI-MACHINES.md` builds on. **With none of these set, a run is today's run**; the workflow
that sets them comes with phase A step 4.

- `CI_SHARD_TOOLS` (from the plan, e.g. `tmux|`): the tools of the machine that runs each bridge shard, handed to the
  runner as `--pile-tools`; a part machine missing a tool its pile needs refuses the part (`error`) and the machine that
  runs check takes it (docs/CI-MACHINES.md, "Tools a test file needs").
- `CI_REMOTE_JOBS` (phase B, `image` with `CI_TITAN_IMAGE=on`): jobs another machine of the run posts. They are left out
  here (not run, nothing posted) and the rest is a default run, skips planned as before; `ci-runner.sh fallback` takes one over
  in a run of its own when that machine does not answer.
- `--sha <full sha>`: the commit the plan fixed. A PR or ref that now points elsewhere is tested by its newer run; this one says
  so, tests nothing and posts nothing.
- `CI_STATUS_PREFIX` (`local-ci`, `ci-part` or `report-ci`): where a job's status goes. The part jobs (`bridge-shard-1`,
  `bridge-shard-2`, `vitest`, `browser-e2e`) and the report-only ones (`linux`, `stock-mac`) are refused under `local-ci/`, so
  they can never post into a gating context. A run's record keeps each context, so a cancel closes it under its own prefix.
- `CI_ATTEMPT_URL` (the workflow attempt's link prefix): two answers for one context. A context another machine of this attempt
  already answered is not run; right before a final post the commit's full status list is read again, so a red from any
  machine of the attempt stays red (with its own words) and a second green posts nothing; a cancel re-posts that red, not an
  error. Without it nothing is read.
- The part jobs run a piece of `check`: `bridge-shard-K` is `test-parallel.ts --skip test/schedules/ --shard K/2` on
  `CI_PART_JOBS` processes (dropped, with nothing posted, for a commit whose runner has no `--shard`), `vitest` is the root
  suite on `CI_PART_WORKERS` workers. `linux` runs the supervisor files and `history-corrupt.test.ts` on 2 processes.
- `CI_REMOTE_PARTS` (`<part>:<machine> ...`, with `CI_RUN_ID` for the jobs API): `check` folds those parts in instead of running
  them. The quiet group and the loud group become one hold of `suites`; at its end a part whose machine never picked it up
  runs here; one still working gets `CI_PART_WAIT` (120 s) and then runs here too (a part queued for a lock on its own machine does
  not use that wait up, up to `CI_PART_LOCK_WAIT_MAX`, 2700 s: `docs/CI-MACHINES.md`, "A part queued for a lock"). A part red on its machine fails `check`
  ("bridge shard 2 failed on cyclops; see its run"); a pass says where each part ran. Without `CI_ATTEMPT_URL` every part
  runs here.
- `CI_OWNER_MACHINE=1` (Delphi): before its slot the run refuses, naming the reason, if the runner's user is an admin, can list
  the owner's home (`CI_LIVE_HOME`, default `/Users/$CI_LIVE_OWNER`), live folders or tmux folder (`CI_LIVE_TMUX`), has
  `claude` or `chronos` on `PATH`, or runs inside tmux.
- `docker_up` on a Mac leaves a `colima-start` marker in the run's record only while a `colima start` it began runs, and only if `colima status` said the VM was down first. A reap (`ci_end_run`) stops that profile only if the marker is there and `docker info` still fails: a VM that is up and serving another run is never stopped.
- `docker_up` on Linux starts rootless Docker with `systemctl --user start docker`; colima only on a Mac.

Self-hosted jobs check the workspace filesystem before checkout or job work (not the close, inbox, relays and green jobs,
which must run on a full disk, and not GitHub-hosted runners). On WSL it also checks the Windows C drive
when mounted at `/mnt/c`. Set the repository variables `CI_DISK_WARN_GB` and `CI_DISK_FAIL_GB` to whole GB thresholds
(defaults 50 and 10). Below the warning threshold, the check adds a warning annotation and writes it to the job summary.
Below the failure threshold, the check fails the job.

The Linux image jobs (ci.yml image, ci-runner.yml titan) prune unused Docker build cache and dangling images after the build
attempt. The Mac jobs never prune: the Mac's Docker is the owner's own. Set `CI_DOCKER_CACHE_KEEP`
as a repository variable with a Docker storage size such as `20GB` (the default).

`ci-runner.sh` has the commands the split workflow calls (phase A step 3):

- `plan`: the commit, fixed once (a PR's head, a push's sha, a dispatch's ref resolved once), and each machine's jobs from the
  repository's switches: `CI_DELPHI` and `CI_CYCLOPS` (`on` sends their parts there and tells Lemnos to fold them in; `shadow`
  runs them there as well, only recorded), `CI_HESTIA` (`on`: the report-only Linux job). Lines for `$GITHUB_OUTPUT`: `sha`,
  `remote_parts`, `delphi`, `cyclops`, `hestia`, `titan`. Lemnos still plans its own skips, so with every switch off the run is
  today's.
- `run` passes `CI_PLAN_SHA` as `--sha`, and `GITHUB_RUN_ID` as `CI_RUN_ID`. On a part or report-only machine (`CI_RUN_JOBS`)
  it runs those jobs under `ci-part/` (or `report-ci/` for `linux`), with `--full` on the nightly and a dispatch; one that
  starts after `check` was answered in this attempt tests nothing.
- `fallback`, after Lemnos's own run: each gating job handed elsewhere (`CI_FALLBACK`, `<machine>:<job,...>`, phase B on) with
  no final answer in this attempt is run here, in one `ci-local.sh` call: at once when its machine never picked it up or ended
  without answering, after `CI_REMOTE_DEADLINE` (900 s from the run's start) when it is still working.
- `preflight`: the owner's-Mac check (`ci-local.sh --preflight`), the first step of the Delphi job.
- `guard` refuses every pull request (a PR runs only the hosted `pr-hosted` job) and a `CI_RUN_JOBS` that is not check's parts or `linux` alone.

**The workflow (phase A step 4).** `.github/workflows/ci-runner.yml` has six jobs: `plan` (fixes the commit and reads the
repository variables `CI_DELPHI`, `CI_CYCLOPS`, `CI_HESTIA`; a base whose `ci-runner.sh` has no `plan` plans nothing, so the run
is the one-machine run), `ci` (Lemnos, as before, given the planned commit and the parts to fold in), `delphi`, `cyclops` and
`hestia` (each skipped unless `plan` gave it jobs; `delphi` sets `CI_OWNER_MACHINE: 1` itself and runs the preflight first;
`hestia` is `continue-on-error`; each uploads its own logs on a failure), and `close`. Only when a part of check runs elsewhere
do Lemnos's statuses link to the run's attempt (`.../attempts/<n>#lemnos`) and read the attempt's other answers; with every
switch off they link to the run, as before. `close` runs only when a remote job was planned, after `ci`, checks nothing out,
and cancels the run when a remote job is still queued once Lemnos is done (its machine is off). It decides from the jobs' states,
so a run whose `ci-local.sh` reused another run's result is closed the same way; it waits up to an hour for a remote job still
working, and never fails the run. With no variable set the remote jobs and `close` are skipped, and the five statuses are
today's, with today's links; the run gains the `plan` job and `--sha`.

## A fast answer: report-ci/fast

A run that tests `check` and posts its answers also posts `report-ci/fast`, about 3 minutes in: `pnpm typecheck`, `pnpm lint` and
the unit tests (every Vitest project but `scripts/`, the CI and install suites) that the change since `check`'s last pass can reach
(`vitest --changed <that commit>`, by imports; a change to `package.json` or the Vitest config reruns all of them), with no retry,
as in `check`. With no such pass (a rerun, `--full`, the nightly, none in reach) it runs
typecheck and lint only: every unit test took 470 s on 2 workers at nice 15 on a loaded Mac, a second copy of `check`'s beside
its suites.

It is outside the verdict: `ci_classify` reads the five `local-ci/<job>` contexts only, so a red or pending `report-ci/fast`
never changes it, and `check` runs all of it again. A failed fast lane does fail the run, as `check` will. It costs the full run
little: it takes no mutex (never the `suites` one, so it neither waits for nor holds up a running full run's suites) and no slot
of its own, every step runs at `nice -n 15` so the run's jobs come first for the CPU, and Vitest gets `CI_FAST_WORKERS` workers
(2). It reuses the run's one install and build, and its typecheck and lint write nothing (`tsc --noEmit`, `biome check`), so
they cannot race `check`'s. Memory is not limited by nice: two typechecks at once means twice the `tsc` processes. A cancel
closes a pending `report-ci/fast` as an error, like a job; `ci-runner.sh sweep` closes it too. `--no-status` and a run without
`check` have no fast lane, and `--jobs` cannot name it.

## The quick check: `--quick`

`scripts/ci-local.sh --quick` is what a push to `main` gets in place of the five jobs when the repository variable `CI_PUSH_MODE` is
`quick` (docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)": how to arm and disarm it). It is one job, `job_quick`: `pnpm
check:personal` (a warning by default, as in `check`), `pnpm typecheck`, `pnpm typecheck:mod`, `pnpm lint`, the unit tests the change
since the nearest earlier passed `local-ci/quick` or passed full `local-ci/check` can reach (`vitest --changed`; with none in 30 commits, on a rerun, or with GitHub unreadable, ALL of them: it never passes with the tests left out), and the size budget.
It stops at its first red step; the steps after it are NOT RUN lines in its log.

- It posts `local-ci/quick` (`nightly-ci/quick` under `CI_NIGHTLY=1`), and nothing else: none of the five, no `report-ci/fast`.
- It takes no heavy lock and no mutex, and nothing goes to another machine. It is its own job: `--jobs`, `--full` and a
  `CI_STATUS_PREFIX` other than `local-ci` are refused (exit 64) with it.
- A red one is a red main (`ci_classify`, `red_verdict`, the main-red alert); a pass is not green and never moves `green`. A full
  run is a dispatch of the commit: `gh workflow run ci-runner.yml -f ref=<sha> -f run_anyway=true`.
- Run by hand: `scripts/ci-local.sh --ref <sha> --quick` (add `--no-status` to post nothing).

## No proxy in front of localhost

The browser job talks to localhost only. A proxy put in front of it on the CI Mac (web protection software) once failed
`page.goto` with `ERR_UNEXPECTED_PROXY_AUTH`. Under ci-local (`CI_FLAKE_FILE` set) every Playwright config starts Chromium with
`--no-proxy-server`; a spec that sets its own `launchOptions` replaces the project's whole, so it must carry the flag too (a test
checks every one). After the browser download (which may need a proxy), `ci_browser_env` clears `http_proxy`, `https_proxy` and
`all_proxy` (both cases) and sets `NO_PROXY=localhost,127.0.0.1`: that reaches Node and the tools that read those variables. The
browsers on macOS read the system proxy settings, not these variables. WebKit takes no Chromium flag, so nothing here covers it:
a proxy set in System Settings still reaches WebKit. A run by hand changes nothing. Checked in
`scripts/ci-flake-reporters.test.ts` and `scripts/ci-local-runner*.test.ts`.

## A test that failed once

Nothing retries (the owner's rule, since 2026-11-21): a failed test fails, in every job and in the hostile nightly, so a flake is
seen and fixed at its cause. Before, a failed test ran once more; on 2026-11-21 that doubled an 862 s test file in the hostile
run's Vitest step and held a CI slot for two hours. Vitest runs with `--retry=0` (check's step and `report-ci/fast`), the bun runner
does not have `--retry-failed` any more, `scripts/ci-swift-retry.sh` just runs the
command once, the gate has no rerun of known flaky tests (`gate-flakes.sh` is gone), and every Playwright config has `retries: 0`. `scripts/ci-no-retries.test.ts` reads these places, so none can come
back. The flake reporters (`ci-flake-vitest.ts`, `ci-flake-playwright.ts`) and the "passed on retry" status stay, and have
nothing to report: a `CI_FLAKE_FILE` is still made for each job.

## When a job goes red: `scripts/red-triage.ts`

`node scripts/red-triage.ts <sha> <job>` (or `--log <path>`; `--dry-run` only prints, `--parse-only` reruns nothing) reads
`~/.cache/talos-ci/logs/<sha7>-<job>.log`, names the failing Playwright, bun and Vitest tests (Swift ones are named, never rerun), reruns
each failing file `--runs` times (5) alone and `--runs` times under load, and labels each failure. It never flips anything: no status,
stamp, `origin/green`, flake row or job verdict file, and no GitHub call. The reruns hold the heavy lock (`scripts/heavy-lock.sh run`:
the gate's lock, so never beside a CI job or a gate), run in a throwaway `git worktree` of the sha after `pnpm install` and `pnpm build`,
and each has a process-group limit (`--timeout`, 300 s, at most 570 so the 600 s burner never ends it first; `--budget`, 1800 s from the start of the hold with the setup counted, then no new rerun; the longest hold is the setup, 600 s install and 900 s build, or the budget, whichever is more, plus one `--timeout`). A stop (INT, TERM, HUP) ends the reruns at once, stops the one running, removes the checkout and posts nothing; a checkout is renamed to `triage-wt/.trash-<pid>` before it is deleted, so a kill in the middle of the delete leaves a folder the next run's sweep removes at any age; the sweep also removes a checkout left older than 2 hours, but never a symlink, nothing that resolves outside `triage-wt`, nothing whose git record does not point back at it (a copied worktree), and nothing whose owner is still running. The owner is `triage-wt/<name>.pid` beside the checkout (pid, process start time as `ci_proc_start` has it, host): a pid that runs but started at another time is not the owner, and one from another host is never judged. Inside a heavy-lock holder it refuses to rerun (exit 65, as does `--locked` given by hand when something is to be rerun: it is only for the lock's own child). The load is `scripts/cpu-burn.sh`, run beside the rerun as a process of its own and stopped when the rerun ends (never wrapped around it, so the rerun keeps its own stop wait; a burner that ended on its own makes that rerun no result, with a note), every
core, or two fewer while a runner's `.env` sets `CI_WORKERS` (the owner's weekday window). If the lock is not had in 30 minutes the
report is made from the log alone. The report goes to stdout and, unless `--dry-run`, as `alerts/<time>-<sha7>-triage.txt`, which is how
every CI alert reaches the lead (`ci-alerts.sh watch`, `lead-inbox.sh flush`).

A gate's log reads the same way: `--gate-log <path> [<sha>]` (the output of `scripts/gate.sh`, saved under any name; `--log` finds one by its own `gate: ...` lines too). The job is called `gate`, the commit is the one the log names (its `recorded for CI: ... at <sha7>` line, which only a gate that got past the whole bridge suite prints) or the one given after the path, and the report says which step the gate refused at. A Playwright step's package comes from the gate's step name (`e2e specs` is `e2e`, `web browser specs` is `apps/web`). A gate log has no `.notrun` file.

Labels (`scripts/red-triage-label.ts`; the error patterns are one table, `PATTERNS`, and read error lines only, not quoted code): the
reruns decide, a pattern only counts where they do not. **APP-likely** when it fails in every alone run, whatever its error says (a
matching pattern is added as something to read). When it fails some alone runs: **RUNNER** or **TEST** by a pattern in the log or in an
alone failure (environment: port in use, browser install, disk, memory, proxy, web server start, simulator, open files or processes,
browser crash; teardown: a response used after its test ended), else **TEST** (flaky alone). When it passes alone: a pattern in the CI
run's error says **RUNNER** or **TEST**; else **TEST** if it failed under load (an error seen only under load is the load's); else
**NO-REPRO** (it says so when some reruns hung at the time limit). When no alone rerun gave a result: **RUNNER** if the output is an environment error (no test ran), else **UNKNOWN**
(hung alone, or no result). **UNKNOWN** also when nothing was rerun. Not covered: Swift reruns, Python (kit) tests, the mod, image and
mobile jobs, and the Linux machines' own logs.

## git never waits for a person

Titan's runner once hung 4 h 23 m in `git fetch -q origin`: there was no credential, and git waited on a prompt nobody could
answer. `ci-local.sh` and `ci-runner.sh` export `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and (unless set)
`GIT_SSH_COMMAND="ssh -o BatchMode=yes"` (unless the owner set an ssh command of their own), so no git below them asks. Each call that talks to the remote (the fetches, the PR
head's `ls-remote`) also has stdin from `/dev/null` and a time limit, `CI_GIT_LIMIT` (300 s). A small perl in front of it
puts git in a process group of its own; at the limit the whole group (git and its helpers: `git-remote-https`, a credential
helper, ssh) gets TERM, on which git removes its `.lock` files, and 5 s later KILL. The perl holds the limit even if the script
above it is killed, and passes on a TERM, INT or HUP it gets. A `.lock` file made during the call and still there (in the git dir, or the common one of a linked worktree) is named
in the failure line and left alone, since another git may own it. One that fails or is stopped says
which remote and why: `ci-local: git fetch of https://github.com/<repo>.git failed (exit 128): no credential? (git may not ask
for one here); git said: ...`, with no user or token in the link. The fetches are not required (the commit may already be
here), so the run goes on; a PR head it cannot fetch is the run's failure, as before, and a PR head's `ls-remote` that fails
leaves the run testing the head it was given. Tests: `scripts/ci-local-jobs.*.test.ts`
and `scripts/ci-runner-machines.test.ts`, "git never waits for a person".

## A Mac that slept

A laptop that sleeps in the middle of a run gives a weaker pass: a test that waits for something not to happen passes across a
suspend, and a deadline on the wall clock means nothing. So the run asks the Mac when it last woke (`sysctl kern.waketime`, which
counts a brief dark wake too). A job that finished green after a wake that came after the run got its slot **still passes, with
a warning**: a `!` line in the run's output, a `warning:` line in the job's log and "with warnings" in its status. No failure has
been traced to this. A skipped job is exempt. If the wake time can't be read on a Mac, that counts as a sleep; on other systems
the check does nothing. `CI_SLEEP_GUARD=1` puts the old stop back: the job is reported as `error` ("the Mac slept during the run;
result not trusted, re-run") and the run exits 1. The runner also keeps the Mac awake while it works (`caffeinate -i -m -s`),
which is enough plugged in. On battery with the lid shut the Mac sleeps anyway, and then the warning is what tells you.

A Mac that sleeps through the end of a run (the runner process itself frozen, GitHub losing contact) can't answer at all:
the statuses stay pending. See "When the runner is offline" (a pending status is not enforced as a block either).

## Always the PR head

A run resolves the commit once to say what it is queued for, then again after it gets its slot. If the PR moved while it
waited, it tests the new head and says `head moved while queued (old -> new)`. Statuses are posted only for the commit
actually tested: pending when it starts, then the result, all on that one sha. PR heads are fetched into a ref of the
run's own (`refs/talos-ci/run-*`, deleted afterwards), never `FETCH_HEAD`, which concurrent runs would overwrite.

## How the locks work

A lock is a directory created with `mkdir`, the atomic step: exactly one process can create it. It holds `owner` (pid,
the process's start time, a random nonce) and `what` (shown to waiting runs). Release renames the directory away and then
deletes it, so nobody sees a half-removed lock.

The rule: only one live process may believe it holds a lock, however long any of them stalls.

A lock whose owner is dead (the pid is gone, or now belongs to another process: its start time differs) is taken over, never
deleted. The waiter makes a claim, `<lock>/takeover-<owner key>.<n>`, re-reads the owner to make sure the lock was not
released and retaken by a live run since it looked, and then writes itself in. A claim is a symlink whose target names the
claimer: `ln -s` is atomic and refuses a name that exists, so one waiter wins each claim and it can't be seen half-written.

A claim is never taken from a live claimer, however old it is. Age proves nothing: the first version reclaimed a claim after
`CI_LOCK_GRACE` seconds, and a claimer stalled that long woke up, wrote itself in over the waiter that had moved on, and
both held the slot. If a claimer died, the next waiter makes claim n+1 and leaves claim n alone, so no one can remove a live
claim by mistake. The price: a process stopped in the middle of a takeover holds that lock up until it dies or waiters
reach `CI_LOCK_TIMEOUT`. Waiting is the safe way to fail here.

A lock with no `owner` file yet is left alone for `CI_LOCK_GRACE` seconds (default 30) in case its creator is still writing
it. Then a waiter may give it an owner. The first owner is written with `ln`, which refuses to replace one, so a creator that
stalled past the grace period loses and walks away instead of overwriting the waiter. An older lock with a claim directory
from the previous script counts as held for the grace period, then as dead.

If `ps` fails, a live pid counts as alive (only a different start time means the pid was reused). Start times are read in
the C locale and UTC, and once per process, so a later failed `ps` can't make a run stop recognising its own lock.

`scripts/ci-lock-stress.sh <copy of ci-local.sh> [rounds]` stresses all of this (the copy with its `ci-local/` folder beside it): run it beside real load. On 2026-10-31, at
load 25 to 50, against the code before and after this rule:

| Rounds                                           | Before: two live holders | After |
| ------------------------------------------------ | ------------------------ | ----- |
| Process stalled past a 1 s grace (44 rounds)     | 40                       | 0     |
| 10 racers, nothing forced, 1 s grace (52 rounds) | 3                        | 0     |

The default grace is 30 s, so hitting this took a 30-second stall; the shorter grace is how the stress reaches it quickly. A
third count is not a bug: with racers started late, 19 of 30 rounds (old code) and 21 of 30 (new) saw a second winner after
the first had exited. That is a correct takeover of a dead lock, and no two were ever alive together.

Two runs of one commit never test at once, whatever each asked for. The second waits for the first. Then, if both were asked to run
the same way (`--latest`, posting or not, a forced desktop job, GUI tests), it takes the first one's result for each job they
share and posts nothing for those, so a failure cannot be overwritten by a later pass. Any other job it tests itself. If the first
died, the second tests everything. A new run also waits for a run of the old single-lock script (`~/.cache/talos-ci/lock`, same
port as slot 1) to finish; that lock is never touched.

To see who holds what: `cat ~/.cache/talos-ci/locks/*/what`. Nothing needs clearing by hand after a crash: the next run
takes the dead run's slot over.

`scripts/ci-local-runner*.test.ts` covers what the runner needs of this script: a cancelled or killed run leaving no pending
status, no held lock (a mutex from inside a job too), no container, image tag, half-started colima, worktree or temp dir; the
watchdog surviving a runner that signals everything under the job; `--reap`; the text and link of the statuses; and the sleep
check. `scripts/ci-runner.test.ts` covers `scripts/ci-runner.sh` and the two workflow files: the fork and ref guard, the pins,
the sizing, the cache check, the call into `ci-local.sh`, the sweep, and what the workflows say (token, triggers, no
interpolation into a command, `ci.yml` still manual-only).

`scripts/ci-local-jobs.*.test.ts` covers a run from the inside: jobs that can only finish if they overlap, a failing job, a job
killed from outside, a cancelled run stopping what its jobs started, and one shared install and build.
`scripts/ci-local-jobs-gates.*.test.ts` (the same harness) covers every gate of `check` and `browser` failing the run on its own.

The tests are `scripts/ci-local-slots.test.ts` (part of `pnpm test`): the stale-takeover race with many waiters, a
waiter that looked before someone else took the lock, pid reuse, the grace period, the load guard, the mutex, per-slot
ports, a queued `--pr` run whose PR gets a new commit while it waits, a run under another `HOME` leaving a live slot's temp
dir alone, and the whole desktop script running under its mutex.

`scripts/e2e-clock-sweep.sh` is not part of CI (it takes about an hour): it runs `e2e/tests/schedules.spec.ts` with
`E2E_NOW` at every hour of a plain day and around both clock changes. Run it after changing that spec or its harness.
