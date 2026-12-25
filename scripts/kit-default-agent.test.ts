// gate-reads: kit/CLAUDE.md kit/scripts/render-default.py
// A new agent works right away: kit/scripts/render-default.py turns the shipped placeholder into a real CLAUDE.md, and only that file, byte
// for byte. kit/scripts/test-default-agent.sh (run by kit-tests.test.ts) covers the render and the upgrade end to end.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

it('render-default.py names the shipped placeholder by its hash, so an edited CLAUDE.md is never rendered over', () => {
  const py = readFileSync(join(ROOT, 'kit/scripts/render-default.py'), 'utf8')
  const placeholder = readFileSync(join(ROOT, 'kit/CLAUDE.md'))
  expect(py).toContain(`PLACEHOLDER_SHA256 = "${createHash('sha256').update(placeholder).digest('hex')}"`)
})
