import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const run = (...args: string[]) =>
  spawnSync('node', [join(root, 'scripts/native-fixtures.ts'), ...args], { cwd: root, encoding: 'utf8' })

describe('scripts/native-fixtures.ts', () => {
  it('--check passes against the committed fixtures', () => {
    const r = run('--check')
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
  })
})
