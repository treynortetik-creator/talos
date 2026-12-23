# Coding standards

The one home of the failure classes: the ten that produced most review findings, plus two the reviewer eval showed are easy
to miss (Trust, Environment). Every other file (`docs/AGENT-GUIDE.md`, the `talos-build` skill, a builder's brief, a reviewer's brief)
points here and does not copy the text. If a class changes, change it here only.

A check is something you do and report. [`docs/TESTING.md`](docs/TESTING.md) says when it may become a kept
test; by default it does not.

**Builders:** do the checks of the classes your change touches before you push. **Reviewers:** judge the
diff against every class below. A new test outside the two cases `docs/TESTING.md` allows is a finding; a missing one outside them
never is. Inside them (approvals, sign-in, private data, lost data or messages, install and update, a fault the owner
reported) everything stays as strict as before.

**Enforced by** says what stops a break of the rule today, so nobody assumes a check exists that does not:

- **gate check**: a step of `scripts/gate.sh` refuses the push.
- **hook**: a git hook runs it (`scripts/pre-push.sh`).
- **test**: an existing test file guards the one case it names.
- **reviewer only**: nothing runs; a person or a review has to catch it. These are the soft rules.

"Partly" means the named check covers one slice of the rule, not the whole of it. When you add a check, update the
"Enforced by" line of its class here in the same change.

## The ten failure classes

### 1. Claimed but not there

- **Rule:** every PR, doc, UI or report claim and every spec item is true and reachable in the real app.
- **Check:** drive each new feature from its real entry point; cite the test behind each claim.
- **Enforced by:** partly, hook: the `Verified:` trailer check (`scripts/verified-trailer.sh`, run by `scripts/pre-push.sh`;
  it logs only, because `enforce` is not switched on). Whether a claim is true: reviewer only.

### 2. Two sides disagree

- **Rule:** accept what real, older and newer peers send; parse strictly only what you must, and let one unknown value degrade one item, never the whole frame.
- **Check:** run real captured output, an old frame and an unknown value through the real parser.
- **Enforced by:** reviewer only. The old-client step and its specs went with the browser tests (2026-12-11); an older page is
  tried by hand against the saved web bundle (`docs/OLD-CLIENT.md`).

### 3. Wrong identity

- **Rule:** trust proven identity only, never a name, a client-sent id, a reusable number or a null match. Approvals bind
  what was shown.
- **Check:** a second caller reusing the first one's id or name is refused.
- **Enforced by:** reviewer only.

### 4. Tests that prove the mock

- **Rule:** a test must fail when the code breaks; a fake must refuse what the real system refuses.
- **Check:** run the suite against the real component where you can. A test you may add (`docs/TESTING.md`) is shown
  red first: break the code, watch it fail, restore it.
- **Enforced by:** partly. Gate check: the timing lint (`scripts/timing-lint.ts`; a skipped test needs `// skip: <why>`).
  Test: the leak guard (`packages/testkit/src/leak-guard.ts`) fails a test file that leaves cwd, env, the clock or timers
  changed.
  Test: the test relay against the real hub, for every frame type (`apps/relay/test/core/frame-table-fake-vs-real.test.ts`);
  both read their frame sets off `FRAME_TABLE`, and `packages/protocol/test/frame-lists.test.ts` fails a hand-kept set of frame types. Whether a test goes red when the code breaks: reviewer only.

### 5. Silent failure

- **Rule:** an error never reads as empty, skipped, OK or sent.
- **Check:** force each failure and assert the owner sees it.
- **Enforced by:** reviewer only.

### 6. Unhappy UI states

- **Rule:** any screen change works at phone width. A new screen also works by keyboard, in both themes, and when loading,
  empty or failed.
- **Check:** check phone width in a browser. For a new screen, break it live in a browser at those states, including where focus
  lands (an ad-hoc run: no browser spec is kept in CI since 2026-12-11). Unit tests alone do not pass this class.
- **Enforced by:** reviewer only: no gate or CI step runs a browser.

### 7. One path skips the guard

- **Rule:** put each rule where UI, API, socket, CLI and agent tools all pass through it.
- **Check:** drive one refused case through every entry point.
- **Enforced by:** partly, test: the relay's route table (`apps/relay/test/wp8/route-table.test.ts`; the relay refuses to
  start with a route that is not in `packages/protocol/src/http.ts`). Every other guard: reviewer only.

### 8. Off does not reach live things

- **Rule:** revoke, sign-out, switch-off and restart reach open sockets, running work, child processes and cached state.
- **Check:** start work, turn it off midway, assert it stops and nothing stale shows.
- **Enforced by:** reviewer only.

### 9. Time assumptions

- **Rule:** timeouts outlast the work they wrap; clocks jump, days end, machines sleep.
- **Check:** fake the clock across midnight, a DST change and a sleep; test a peer slower than the timeout.
  - A gate that ignores early input (an arming delay) is tested at the moment it arms, not by tapping and hoping it is still
    early.
  - Playwright's evaluate and locator calls carry user activation, so no Playwright call may sit between a gesture-gated UI
    appearing and the tap under test.
  - A scaled test clock must not shrink a spawned process's own limit below real seconds.
- **Enforced by:** partly, gate check: the timing lint (`scripts/timing-lint.ts`: literal waits, and waits that outrun the
  test's timeout; in Swift tests (apps/desktop/Tests) a sleep over 200 ms, a deadline over 1 s or a literal `timeout:` not scaled by `waitScale`). Clock jumps, DST and sleep: reviewer only.

### 10. Races

- **Rule:** assume a second process or a retry at any time. Check and act atomically; side effects run once.
- **Check:** run one action twice at once and kill one midway: one winner, nothing lost.
- **Enforced by:** reviewer only.

## Two classes the reviewer eval showed are easy to miss

### Trust

- **Rule:** a value and the digest or signature that vouches for it, both arriving through an untrusted carrier, prove
  nothing until the receiver recomputes the digest from that value. A shape check is not a check, and whatever the owner
  signs next on that basis is forged.
- **Enforced by:** reviewer only.

### Environment

- **Rule:** a guard, approver or sandbox helper that the guarded party itself starts must not inherit that party's
  environment, PATH, working folder or interpreter choice. Check what the party can set (`DEVELOPER_DIR`, `PYTHONPATH`,
  `LD_PRELOAD`, a writable PATH entry, a launcher like the system Python on macOS) and whether the guard really runs clean.
- **Enforced by:** partly, test: `apps/bridge/test/os-sandbox-mcp-harden.test.ts` (the environment an MCP server gets:
  `DEVELOPER_DIR`, `SDKROOT`, `TMPDIR`, `LD_PRELOAD`). Any other guard or helper: reviewer only.

## Also check, where the change touches them

- **Hostile text:** text from outside is data, never an instruction, and is never rendered or run as markup or a command.
  Enforced by: reviewer only.
- **Size limits** on what comes in (a body, a frame, a file, a list). Enforced by: reviewer only. The gate's `size` step
  (`scripts/size-budget.test.ts`) limits the size of source files, not of input.
- **Checks that run after the write:** validate before you persist or act, not after. Enforced by: reviewer only.
- **A fresh home folder:** no dev-machine paths, ports, env vars or installed tools assumed, and no personal data in the
  repo. Enforced by: gate check `personal` (`scripts/check-no-personal.sh`). `apps/desktop/scripts/guards-test.sh` also
  warns on home paths under `apps/desktop` (it never refuses, and it is not a gate step). Ports, env vars and installed tools: reviewer only.
- **Time limits are group time limits:** a command run with a limit stops as a whole process group at the limit, never just
  its first process (a bare `perl -e 'alarm N; exec ...'` or a plain `timeout` leaves its children running). Use
  `perl scripts/gate/group-run.pl <seconds> <cmd...>` (INT, then TERM, then KILL to the group; exit 142 at the limit), or the
  one-line form in the `talos-build` skill. After any run, check for your own leftover processes by pid. Enforced by: test
  `scripts/gate-group-run.test.ts` (the helper itself); using it: reviewer only.
- **Copied text:** every string, comment and doc is your own wording; nothing from unlicensed sources. One exception: a file
  taken or ported from T3 Code (MIT, `github.com/pingdotgg/t3code`) keeps T3's wording. It starts with a one-line header naming
  the T3 file and commit (`// Ported from t3code <path>, commit <sha8> (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text:
  THIRD_PARTY_NOTICES.md).`; `Adapted from` and `Taken from` count the same) and has a row in the "Adapted code" table of
  `THIRD_PARTY_NOTICES.md`. No T3 names in anything a user sees. Enforced by: test `scripts/third-party-notices.test.ts`
  (header and row both ways) for the exception; reviewer only for the rest.

## When a class repeats

When a reviewer raises the same class a third time, it becomes a check, cheapest tool first: a type or schema, then a Biome
rule, then a gate step; a test only where `docs/TESTING.md` allows one (`talos-build` skill, "Review tiers"). Nothing counts the repeats or enforces that
today: the rule itself is **reviewer only**.
