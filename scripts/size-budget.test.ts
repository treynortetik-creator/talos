// The size rules, run inside `pnpm test`: AGENTS.md past its limit fails. A new production file past 1,000 lines, a new function
// past 300, or an addition to the closed list of those already over (scripts/size-budget.json) prints a warning and never fails.
// scripts/size-report.ts is the one definition of a line and of which files count. The gate also prints one `size: warning:` line
// per production file over 1,000 lines (size-report.ts --warn), listed giants included.
// Nothing here reads a clock or compares against a time: sizes are counted, never timed.
import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { loadBudget, ROOT } from './size-report.ts'

// A test that reads the whole repo, here or in a child process: seconds alone, many times that when other work shares the machine.
const WHOLE_REPO = { timeout: scaled(120_000) }

// A run of the real script over the real tree scans every file again, so each output mode runs once per file and is shared.
const runCache = new Map<string, ReturnType<typeof spawnSync<string>>>()
const runReal = (...args: string[]) => {
  const key = args.join(' ')
  let out = runCache.get(key)
  if (!out) {
    out = spawnSync(process.execPath, [join(ROOT, 'scripts/size-report.ts'), ...args], { cwd: ROOT, encoding: 'utf8' })
    runCache.set(key, out)
  }
  return out
}

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('the size report script', () => {
  const run = runReal

  it('prints the same counts the budget check uses, and exits 0', WHOLE_REPO, () => {
    const b = loadBudget(ROOT)
    const out = run()
    expect(out.status).toBe(0)
    expect(out.stdout).toContain(`Production files over 1,000 lines: ${Object.keys(b.filesOverLimit).length}`)
    expect(out.stdout).toContain(
      `Production TypeScript functions over 300 lines: ${Object.keys(b.functionsOverLimit).length}`,
    )
    // the file count is written with a thousands comma too, from 1,000 files
    expect(out.stdout).toMatch(/^core\s+[\d,]+\s+[\d,]+$/m)
  })
})
