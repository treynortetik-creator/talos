// The rule strings a thread worker's settings carry, on the vectors the Mac's tests also run (apps/desktop/Tests/Fixtures/
// always-allow-rules.json, WorkerAlwaysRules.swift): the escaping, which stored entries count and which are granted.
// gate-reads: apps/desktop/Tests/Fixtures/always-allow-rules.json
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alwaysToolRuleString } from '@talos-app/protocol'
import { workerAlwaysRules } from '../src/always-rules.ts'

type Vectors = {
  strings: Array<{ tool: string; content: string; rule: string | null }>
  lists: Array<{ name: string; thread: string; config: unknown; tripwire: unknown; expect: string[] }>
}
const vectors = JSON.parse(
  readFileSync(join(import.meta.dir, '../../desktop/Tests/Fixtures/always-allow-rules.json'), 'utf8'),
) as Vectors

describe('the shared Always allow vectors', () => {
  test('each rule is written as the vectors say', () => {
    for (const v of vectors.strings)
      expect(alwaysToolRuleString({ tool: v.tool, content: v.content }) ?? null).toBe(v.rule)
  })

  for (const v of vectors.lists)
    test(v.name, () => {
      const home = mkdtempSync(join(tmpdir(), 'talos-always-'))
      try {
        writeFileSync(join(home, 'config.json'), JSON.stringify(v.config))
        writeFileSync(join(home, 'tripwire.json'), JSON.stringify(v.tripwire))
        expect(workerAlwaysRules(home, v.thread)).toEqual(v.expect)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
})
