// The committed frame fixtures are what scripts/gen-fixtures.ts makes today. A schema change that adds a field with a default
// (media_keep_days in config.sync and ready) leaves the old fixtures parsing, so only a regeneration shows they are stale.
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

it('the committed fixtures are the ones the generator makes now (only the random signatures may differ)', () => {
  const r = spawnSync('bun', ['scripts/gen-fixtures.ts', '--check'], { cwd: root, encoding: 'utf8', timeout: 60_000 })
  expect(r.stderr).toBe('')
  expect(r.status).toBe(0)
}, 70_000)
