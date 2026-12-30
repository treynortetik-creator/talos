// gate-reads: apps/desktop/Tests/Fixtures/*
// The input box in the Mac's real Claude Code captures (apps/desktop/Tests/Fixtures; their READMEs say where each came from).
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { draftPresent } from '../../src/supervisor/screen.ts'

const FIX = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures')
const rows = (path: string) => readFileSync(resolve(FIX, path), 'utf8').split('\n')

// P3d3: the pointer is never typed onto the owner's draft. Placeholder and draft can read the same, so the colours decide
// (`capture-pane -e`): dim text and the reverse-video cursor are the placeholder. The same captures the Mac's tests read.
describe('a draft in the input box, by its colours', () => {
  const R = 'real-2.1.318'
  it('the real captures say whether there is a draft, the one that reads like the placeholder too', () => {
    for (const [name, draft] of [
      ['input-e-idle-placeholder', false],
      ['input-e-real-draft', true],
      ['input-e-draft-looks-like-placeholder', true],
      ['input-e-cleared', false],
    ] as const)
      expect([name, draftPresent(rows(`${R}/${name}.txt`))]).toEqual([name, draft])
  })
})
