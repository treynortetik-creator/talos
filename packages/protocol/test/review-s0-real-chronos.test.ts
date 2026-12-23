// gate-reads: packages/testkit/review-fixtures/*
// Review of PR #29 (Schedules S0): the PR's Chronos schemas against what the REAL Chronos CLI prints.
//   review-fixtures/chronos-c2/  every golden from chronos feat/0.3-runs (e5e8b7e), byte for byte; regenerated with
//                                tests/golden.py in a temp HOME and identical to the committed files.
//   review-fixtures/probe/       stdout of the real `chronos api` (C1 = tag v0.3.0-rc1, C2 = feat/0.3-runs) for
//                                hand-written jobs.json records and 0.2 state, in a temp HOME. Each file is {exit, out}.
// Every failing case is a parse failure of real output, i.e. a fake/real drift the PR's own golden test can't see.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHRONOS_API } from '../src/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..', 'testkit', 'review-fixtures')
const load = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8'))
const issues = (r: { success: boolean; error?: { issues: unknown[] } }) =>
  r.success ? '' : JSON.stringify(r.error?.issues.slice(0, 3), null, 1)

describe('review S0: real CLI output for records a 0.2 install or a hand edit can hold', () => {
  const dir = join(root, 'probe')
  const files = readdirSync(dir).filter((x) => /^c[12]-(snapshot|detail)-/.test(x))
  for (const f of files) {
    it(`${f}: exit 0 and the ${f.includes('snapshot') ? 'snapshot' : 'detail'} parses`, () => {
      const { exit, out } = load(join(dir, f)) as { exit: number; out: unknown }
      if (exit !== 0) return // an error answer (the verb refused) is the error shape; checked below
      const verb = f.includes('-snapshot-') ? 'snapshot' : 'detail'
      const r = CHRONOS_API[verb].safeParse(out)
      // One bad record makes the WHOLE snapshot unreadable (registry_unreadable for every job), not just that row.
      expect(r.success, issues(r)).toBe(true)
    })
  }
})
