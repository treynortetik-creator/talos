// gate-reads: examples/config.default.json examples/config.five-threads.json docs/SPEC.md
import { describe, expect, it } from 'vitest'
import { SETTINGS_TABLE, settingsTableProblems } from '../src/index.ts'

type Rows = Record<string, Record<string, unknown>>
// the agent rules hold zod schemas (functions), which cannot be cloned; the rules under test do not read them
const copy = (): Rows =>
  Object.fromEntries(
    Object.entries(SETTINGS_TABLE).map(([p, r]) => {
      const { agentRule: _rule, ...rest } = r as Record<string, unknown>
      return [p, structuredClone(rest)]
    }),
  ) as Rows
const problems = (t: Rows) => settingsTableProblems(t as never)

describe('rules the table keeps so no row is silently ignored', () => {
  it("today's table breaks none of them", () => {
    expect(problems(copy())).toEqual([])
  })
})
