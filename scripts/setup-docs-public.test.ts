// gate-reads: scripts/export-public.sh README.md SETUP.md docs/SETUP.md
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')

it('public setup guides do not depend on files omitted from the export', () => {
  const r = spawnSync('bash', [join(root, 'scripts', 'export-public.sh'), '--print-excludes'], { encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  const excludes = r.stdout.trim().split('\n').filter(Boolean)
  expect(excludes.length).toBeGreaterThan(0)
  for (const file of ['SETUP.md', 'docs/SETUP.md', 'README.md']) {
    const text = readFileSync(join(root, file), 'utf8')
    expect(
      excludes.filter((entry) => text.includes(entry)),
      file,
    ).toEqual([])
  }
})
