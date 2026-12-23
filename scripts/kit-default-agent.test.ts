// gate-reads: kit/templates/CLAUDE.md.tmpl kit/CLAUDE.md kit/.claude/rules/talos-defaults.md kit/.upgradeignore kit/scripts/render-default.py AGENTS.md CLAUDE.md docs/AGENT-GUIDE.md
import { createHash } from 'node:crypto'
// K5b: a new agent works right away. The template says "the owner" (so a rename needs no rewrite), has no setup-first section 0,
// and the floor rules ship as a Talos-owned file. The shell test kit/scripts/test-default-agent.sh (run by kit-tests.test.ts)
// covers the fresh render and the upgrade carve-out end to end.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const read = (f: string) => readFileSync(join(ROOT, 'kit', f), 'utf8')

describe('default agent template', () => {
  it('puts every floor rule in talos-defaults.md, short', () => {
    const rules = read('.claude/rules/talos-defaults.md')
    for (const phrase of [
      'do not retry or route around',
      'never sends, posts, deletes, spends or shares',
      'carries the substance',
      'second channel poller',
      'Never infer who approves',
      'NEVER_DO',
      'GUARDRAILS',
    ])
      expect(rules, phrase).toContain(phrase)
    expect(rules.split(/\s+/).length).toBeLessThan(500)
  })
})

const ROOT_PIN = join(import.meta.dirname, '..')

describe('render-default.py pins the shipped placeholder by hash', () => {
  it('PLACEHOLDER_SHA256 is the sha256 of kit/CLAUDE.md, so an edited placeholder is never rendered over', () => {
    const py = readFileSync(join(ROOT_PIN, 'kit/scripts/render-default.py'), 'utf8')
    const pinned = py.match(/PLACEHOLDER_SHA256 = "([0-9a-f]{64})"/)?.[1]
    const actual = createHash('sha256')
      .update(readFileSync(join(ROOT_PIN, 'kit/CLAUDE.md')))
      .digest('hex')
    expect(pinned).toBe(actual)
  })
})
