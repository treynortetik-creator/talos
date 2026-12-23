// A main checkout's deny rules are carried to a linked worktree too (#2174). A rule that climbs out with `..` is repeated there only
// when it still covers the worktree. The wiring test (workers-wiring.test.ts) skips on a case-folding temp folder; this one runs there.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { absolutize } from '../../src/supervisor/worker-policy.ts'
import { folderNarrowingRules } from '../../src/worker/project-settings.ts'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function carried(rules: string[]): string[] {
  const main = mkdtempSync(join(tmpdir(), 'talos-also-at-'))
  roots.push(main)
  mkdirSync(join(main, '.claude'))
  writeFileSync(join(main, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: rules } }))
  const { deny, refused } = folderNarrowingRules([{ folder: main, agent_folder: false, also_at: '/b/wt' }], absolutize)
  expect(refused).toBeNull()
  return deny.filter((r) => r.includes('(//b/'))
}

test('a rule that climbs out and still covers the worktree is carried there', () => {
  for (const rule of [
    'Read(../*/.env)',
    'Read(../**/.env)',
    'Edit(../**)',
    'Edit(../**/secrets/**)',
    'Edit(../WT/keys/**)',
    'Read(../w?/.env)',
  ])
    expect(carried([rule]), rule).toHaveLength(1)
})

test('a rule about a neighbour is not repeated from the worktree', () => {
  for (const rule of ['Edit(../other/**)', 'Read(../wt2/.env)', 'Read(../other*/../x/.env)'])
    expect(carried([rule]), rule).toEqual([])
})
