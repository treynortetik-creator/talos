// Fixtures for scripts/red-triage.test.ts: pieces of real CI output, so a parser or a pattern is tried on what the tools print.
// PW_TIMEOUT and PW_ENDED are cut from a real browser job's log (ANSI colours removed; the paths are the scratch checkout's). BUN_PLAIN is
// what `bun test` prints with no GitHub group lines, the output of a rerun made by hand: captured from bun 1.4.4 on a one-test file.

/** A Playwright test that hit its 30 s timeout: the error is about the timeout and a locator, not a teardown. */
export const PW_TIMEOUT = `
  ✘   611 [iphone] › test/schedules/relay.spec.ts:95:1 › edit sends only the touched fields; the card arrives over the socket, is approved, and the list shows the change (30.0s)


  4) [iphone] › test/schedules/relay.spec.ts:95:1 › edit sends only the touched fields; the card arrives over the socket, is approved, and the list shows the change 

    Test timeout of 30000ms exceeded.

    Error: locator.click: Test timeout of 30000ms exceeded.
    Call log:
      - waiting for getByRole('button', { name: 'Edit', exact: true })


      100 |   const { bridge } = await startMac(harness)
      101 |   const dev = await openTab(harness, page, context, bridge, '/schedules/daily-digest')
    > 102 |   await page.getByRole('button', { name: 'Edit', exact: true }).click()
          |                                                                 ^
      103 |   await page.getByLabel('Name').fill('Morning Digest')
      104 |   await page.getByRole('button', { name: 'Review change' }).click()
      105 |   await waitUntil(() => frameOfType(harness, 'schedule.patch').length === 1, 'schedule.patch')
        at /home/alex/.cache/talos-ci/wt/talos-ci-124876e.TB8W/apps/web/test/schedules/relay.spec.ts:102:65

    Error Context: test-results/schedules-relay-edit-sends-32e4a-d-the-list-shows-the-change-iphone/error-context.md

    Retry #1 ───────────────────────────────────────────────────────────────────────────────────────

    Test timeout of 30000ms exceeded.


  1 failed
    [iphone] › test/schedules/relay.spec.ts:95:1 › edit sends only the touched fields; the card arrives over the socket, is approved, and the list shows the change
`

/** A failure whose call log ends with Playwright's own "Test ended." line, which it prints after any test that was cut short. */
export const PW_ENDED = `
  ✘   700 tests/apps.spec.ts:771:1 › E15b. with the switch off the agent’s tool list and instructions have no app tool (20.1s)


  44) tests/apps.spec.ts:771:1 › E15b. with the switch off the agent’s tool list and instructions have no app tool 

    Test was interrupted.

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('heading', { name: 'This device is ready' })
    Expected: visible
    Error: element(s) not found

    Call log:
      - Expect "toBeVisible" getByRole('heading', { name: 'This device is ready' }) with timeout 20000ms
      - waiting for getByRole('heading', { name: 'This device is ready' })
      - Test ended.



  1 failed
`

/** One failing test of one file, as plain \`bun test\` prints it (no ::group:: lines), under test-parallel's own "<file>: exit N" line. */
export const BUN_PLAIN = `
test/tools.test.ts: exit 1
bun test v1.4.4 (38afee6c8)

test/tools.test.ts:
1 | import {test,expect,describe} from "bun:test"
2 | describe("registration",()=>{test("the four tools",()=>{expect(22).toBe(21)});test("ok",()=>{expect(1).toBe(1)})})
                                                                       ^
error: expect(received).toBe(expected)

Expected: 21
Received: 22

      at <anonymous> (/scratch/wt/apps/bridge/test/tools.test.ts:2:68)
      at <anonymous> (/scratch/wt/apps/bridge/test/helpers.ts:167:9)
(fail) registration > the four tools [0.24ms]
(pass) registration > ok [0.10ms]

 1 pass
 1 fail
 2 expect() calls
Ran 2 tests across 1 file. [3.00ms]
`

/**
 * A scripts/gate.sh log that stopped in one test step: the gate's own lines are copied from a real passing gate's log (nothing here names a
 * computer or a person), the step's output is what its tool prints (Playwright's list reporter, bun's plain output, Vitest's default one),
 * and the last line is what scripts/gate.sh `refuse` prints. No real failing gate log was at hand when this was cut: the step output is
 * the fixtures above, in the place the gate prints it. `sha7` is the commit a passing "whole bridge suite" step records itself against.
 */
export function gateLog(step: string, output: string, sha7?: string): string {
  return [
    'gate: full gate, not the fast one: scripts/cpu-burn.sh is a gate input (scripts/gate-inputs.txt)',
    'gate: time factor 1: every test budget x1 on this machine (load 4.49 on 18 cores (core floor 1, cap 4), sampled at the start)',
    'gate: bun 1.4.4, SQLite 3.51.0 (bun:sqlite)',
    'gate: typecheck ...',
    'gate: typecheck ok (3 s)',
    'gate: lint ...',
    'gate: lint ok (1 s)',
    'gate: exec bits ...',
    'gate: exec bits ok (0 s)',
    ...(sha7 ? [`gate: recorded for CI: bun-all at ${sha7} (gate 1764260000-123)`] : []),
    `gate: tests (${step}) ...`,
    output.replace(/^\n/, ''),
    `gate: REFUSED: tests (${step}) failed (above)`,
    '',
  ].join('\n')
}

/** What Vitest's default reporter prints for one failing test, as the gate's "vitest related" step shows it. */
export const VITEST_FAIL = `
 FAIL   scripts  kit-tests.test.ts > kit test scripts > test-default-agent.sh
AssertionError: expected 1 to be 0
 ❯ scripts/kit-tests.test.ts:45:5

 Test Files  1 failed (1)
      Tests  1 failed | 30 passed (31)
`

/** One failing e2e test (the e2e package prints no project name). */
export const PW_E2E_FAIL = `
  ✘   16 tests/09-security-surface.spec.ts:52:1 › default-deny: every route refuses an anonymous caller (230ms)

  1) tests/09-security-surface.spec.ts:52:1 › default-deny: every route refuses an anonymous caller

    Error: listen EADDRINUSE: address already in use 127.0.0.1:4891

  1 failed
`

/**
 * A real failing gate log: a full `gate.sh --push` that refused in its "vitest related" step (the kit's memory-reflex speed check, run inside
 * a Vitest test of the root installer, read over its limit). Cut down by hand from 546 lines to these 46: the gate's own lines, the failing
 * Vitest block and the summary; the lines between are gone, so the parser must not depend on them. Paths are <HOME> and <TMP>; the
 * "NNN:" line numbers the cut had in front of each line are taken off. The log names no commit (no step passed that records one).
 */
export const GATE_REAL = String.raw`
gate-push: the fast gate where this change allows it (gate.sh --fast says which, and why); --full for the full gate
gate: full gate, not the fast one: apps/bridge/test/preload-leak-guard.ts is on the keep-out list (scripts/gate-fast-keepout.txt)
gate: the whole bridge suite runs for this change: about 15 minutes or more on 4 cores. To land it from a faster machine instead: git push origin HEAD:refs/heads/handoff/cyclops/<name>, then a machine with the private list runs scripts/gate.sh --push --from origin/handoff/cyclops/<name> (a change to the push path itself cannot be handed off)
gate: time factor 4: every test budget x4 on this machine (load 14.03 on 4 cores (core floor 3, cap 4), sampled at the start)
gate: removed 0 test folders older than a day from <TMP>
gate: bun 1.4.4, SQLite 3.43.2 (bun:sqlite)
gate: typecheck ...
gate: typecheck ok (10 s)
gate: lint ...
gate: lint ok (2 s)
gate: no private list (scripts/personal-denylist.txt) here or in the main checkout: only the generic personal-data rules run
gate: personal ...
gate: personal ok (180 s)
gate: size ...
 Test Files  1 passed (1)
      Tests  44 passed (44)
gate: size ok (8 s)
gate: timing ...
gate: timing ok (1 s)
gate: test-delta: net +24 (added 24, removed 0): unit +24 -0, e2e +0 -0, swift +0 -0
gate: exec bits ...
gate: exec bits ok (0 s)
gate: time factor 4: every test budget x4 on this machine (TALOS_TEST_TIME_FACTOR was already set)
gate: bun 1.4.4, SQLite 3.43.2 (bun:sqlite)
gate: tests (vitest related) ...
 ❯ |scripts| root-install-v1-gate.test.ts (1 test | 1 failed) 1228533ms
   ❯ root install.sh --apply on a kit 1.x folder, with the real gate (1)
     × the kit self-test passes in the upgraded folder, and the owner files are byte-for-byte as they were 1228286ms
⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯
 FAIL  |scripts| root-install-v1-gate.test.ts > root install.sh --apply on a kit 1.x folder, with the real gate > the kit self-test passes in the upgraded folder, and the owner files are byte-for-byte as they were
AssertionError: PLAN
     FAIL  scripts/test-memory-reflex.sh fails -- run it to see which check
   64 passed, 1 FAILED.
FAILED at "2b/7 the gate": THE GATE FAILED (the FAIL lines are above): the failing tests are the kit's own (scripts/test-memory-reflex.sh), unchanged in your folder: a problem in this kit or this Mac's tools, not in your notes. The carry is not done and nothing after the upgrade was written. What to do: 1) roll back: bash <HOME>/Talos/wt/leak-guard/kit/scripts/upgrade.sh --rollback <TMP> --into <TMP> 2) update the kit: git -C <HOME>/Talos/wt/leak-guard pull (if that brings nothing new, the fix is not out yet: report the FAIL lines and wait); 3) run ./install.sh --agent-dir <TMP> --apply again. Without the rollback a new run tests the same copies in your folder, so a fixed kit does not reach them.
- Expected
+ Received
 ❯ root-install-v1-gate.test.ts:60:65
     58|           { groupTimeoutMs: t(840_000) },
     59|         )
     60|         expect(r.code, r.out.split('\n').slice(-60).join('\n')).toBe(0)
     61|         expect(r.out).toContain('CHECKS PASSED')
     62|         expect(r.out).not.toContain('GATE FAILED')
 Test Files  1 failed | 975 passed | 2 skipped (978)
      Tests  1 failed | 15842 passed | 2 expected fail | 45 skipped (15890)
gate: REFUSED: tests (vitest related) failed (above)
gate-push: REFUSED: the gate failed (above); no failure could be excused: main has no red verdict (its newest finished CI run passed, or its statuses could not be read)
`
