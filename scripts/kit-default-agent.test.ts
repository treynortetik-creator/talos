// gate-reads: kit/CLAUDE.md kit/scripts/render-default.py
import { createHash } from 'node:crypto'
// The shell test kit/scripts/test-default-agent.sh (run by kit-tests.test.ts) covers the fresh render and the upgrade carve-out.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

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
