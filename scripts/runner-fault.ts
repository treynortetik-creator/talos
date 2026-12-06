// scripts/runner-fault.ts: is this test output a RUNNER fault (the machine or its browser, not a test)? Reads the output on stdin;
// exit 0 and the reason on stdout when red-triage-label's PATTERNS (the one table) match a RUNNER row AND no test failed, exit 1
// and nothing otherwise. A failed test always stays a failure: Playwright's own count ("2 failed", a "\u2718" result line) is the
// guard, so a stray ENOTFOUND or EADDRINUSE line beside a real assertion never turns it into RUNNER. A run that ended without
// its summary at all (the browser or the machine died) has no count and can be RUNNER. Used by ci-local.sh's browser job on Titan
// (scripts/ci-local/jobs-mod-browser.sh).
import { readFileSync } from 'node:fs'
import { matchPattern } from './red-triage-label.ts'

const text = readFileSync(0, 'utf8')
const failedCount = [...text.matchAll(/^\s*(\d+) failed\b/gm)].some((m) => Number(m[1]) > 0)
const failedLine = /^\s*\u2718\s+\d+\s+\[/m.test(text)
const hit = failedCount || failedLine ? undefined : matchPattern(text)
if (hit?.kind === 'RUNNER') {
  console.log(hit.why)
  process.exit(0)
}
process.exit(1)
