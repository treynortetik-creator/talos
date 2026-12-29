import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedConfig } from '../src/config-seed.ts'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-seed-'))
  roots.push(d)
  return d
}

it('two seeders racing leave one intact file, and the loser does not overwrite it', () => {
  const home = tmp()
  const file = join(home, 'config.json')
  let winner = ''
  // the loser looked, saw nothing, and is about to publish: the other seeder publishes first, inside that gap
  const lost = seedConfig(
    file,
    { sdkDefault: false, nowMs: 2_000_000 },
    {
      beforePublish: () => {
        expect(seedConfig(file, { sdkDefault: true, nowMs: 1_000_000 })).toBe(true)
        winner = readFileSync(file, 'utf8')
      },
    },
  )
  expect(lost).toBe(false)
  expect(winner).toContain('"sdk_default": true')
  expect(readFileSync(file, 'utf8')).toBe(winner)
  expect(readdirSync(home)).toEqual(['config.json'])
})

const errno = (code: string) => Object.assign(new Error(code), { code })

it('without hard links, a name that is taken is still never overwritten (a dangling link too)', () => {
  const home = tmp()
  const file = join(home, 'config.json')
  const link = () => {
    throw errno('EPERM')
  }
  let winner = ''
  const lost = seedConfig(
    file,
    { sdkDefault: false, nowMs: 2_000_000 },
    {
      fs: { link },
      beforePublish: () => {
        expect(seedConfig(file, { sdkDefault: true, nowMs: 1_000_000 }, { fs: { link } })).toBe(true)
        winner = readFileSync(file, 'utf8')
      },
    },
  )
  expect(lost).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(winner)
  expect(readdirSync(home)).toEqual(['config.json'])
})
