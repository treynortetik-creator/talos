// scripts/push-latency.ts: a push's lock wait, gate run and re-gates, three numbers kept apart, from lock-waits.tsv and the reflog.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { type Push, readPushes } from './push-latency.ts'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const A = 'a'.repeat(40)
const P = 'd'.repeat(40)
const T0 = 1_800_000_000
const push = (over: Partial<Push> = {}): Push => ({ sha: P, at: T0 + 3000, ancestors: [A], ...over })

describe('against a real repo and its reflog', () => {
  it('reads "update by push" entries only, with the push time and the commits below', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pl-'))
    dirs.push(dir)
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    }
    const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim()
    const origin = join(dir, 'origin.git')
    const clone = join(dir, 'clone')
    mkdirSync(clone)
    g(clone, 'init', '-q', '-b', 'main')
    writeFileSync(join(clone, 'f'), '1\n')
    g(clone, 'add', '-A')
    g(clone, 'commit', '-qm', 'one')
    g(dir, 'clone', '-q', '--bare', clone, origin)
    g(clone, 'remote', 'add', 'origin', origin)
    g(clone, 'fetch', '-q', 'origin')
    writeFileSync(join(clone, 'f'), '2\n')
    g(clone, 'commit', '-qam', 'two')
    g(clone, 'push', '-q', 'origin', 'HEAD:main') // "update by push"
    const two = g(clone, 'rev-parse', 'HEAD')
    const one = g(clone, 'rev-parse', 'HEAD~1')
    const pushes = readPushes(clone, 'origin/main')
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toMatchObject({ sha: two, ancestors: [one] })
    expect(Math.abs((pushes[0] as Push).at - Date.now() / 1000)).toBeLessThan(600)
  })
})
