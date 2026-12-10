import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { spawnLimited } from './install-spawn.ts'

describe('install-path spawns have a time limit', () => {
  test('a spawn that does not finish is stopped, and the failure names it', () => {
    const t0 = Date.now()
    expect(() => spawnLimited(['sleep', '30'], {}, 300)).toThrow(
      /sleep 30.*did not finish within \d+ ms and was stopped/,
    )
    expect(Date.now() - t0).toBeLessThan(t(10_000))
  })

  test('a spawn that finishes returns its result untouched', () => {
    const r = spawnLimited(['sh', '-c', 'printf hi; exit 3'], { stdout: 'pipe' })
    expect([r.exitCode, r.stdout.toString()]).toEqual([3, 'hi'])
  })

  test('no install-path test file starts a process without the limit', () => {
    const dir = import.meta.dir
    const files = readdirSync(dir).filter((f) => /^install-path.*\.test\.ts$/.test(f))
    expect(files.length).toBeGreaterThan(1)
    for (const f of files) expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(/Bun\.spawnSync\(/)
  })
})
