import { afterEach, expect, it } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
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
const opts = { sdkDefault: true, nowMs: 1_000_000 }

it('seeds a home that exists, and leaves no temp file behind', () => {
  const home = tmp()
  expect(seedConfig(join(home, 'config.json'), opts)).toBe(true)
  expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).sdk_default).toBe(true)
  expect(readdirSync(home)).toEqual(['config.json'])
})

it('refuses a home folder that is not there: no folder, no file', () => {
  const home = join(tmp(), 'typo-home', 'app')
  expect(() => seedConfig(join(home, 'config.json'), opts)).toThrow(home)
  expect(existsSync(join(home, '..'))).toBe(false)
})

it('leaves a dangling symlink at config.json alone', () => {
  const home = tmp()
  const file = join(home, 'config.json')
  symlinkSync(join(home, 'nowhere.json'), file)
  expect(seedConfig(file, opts)).toBe(false)
  expect(lstatSync(file).isSymbolicLink()).toBe(true)
  expect(existsSync(join(home, 'nowhere.json'))).toBe(false)
  expect(readdirSync(home).sort()).toEqual(['config.json'])
})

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

it('a missing home is not made even when the parent of the parent is there', () => {
  const root = tmp()
  mkdirSync(join(root, 'a'))
  expect(() => seedConfig(join(root, 'a', 'b', 'config.json'), opts)).toThrow()
  expect(existsSync(join(root, 'a', 'b'))).toBe(false)
})

const errno = (code: string) => Object.assign(new Error(code), { code })

it('names what to do when the home is missing: make the folder or fix TALOS_APP_HOME', () => {
  const home = join(tmp(), 'gone')
  expect(() => seedConfig(join(home, 'config.json'), opts)).toThrow(/create it, or point TALOS_APP_HOME/)
})

for (const code of ['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS']) {
  it(`seeds a home that cannot hard-link (${code}) by renaming, and leaves no temp file`, () => {
    const home = tmp()
    const file = join(home, 'config.json')
    const link = () => {
      throw errno(code)
    }
    expect(seedConfig(file, opts, { fs: { link } })).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8')).sdk_default).toBe(true)
    expect(readdirSync(home)).toEqual(['config.json'])
  })
}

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

it('a link failure that is not about hard links still throws, with no file and no temp file', () => {
  const home = tmp()
  const link = () => {
    throw errno('EIO')
  }
  expect(() => seedConfig(join(home, 'config.json'), opts, { fs: { link } })).toThrow('EIO')
  expect(readdirSync(home)).toEqual([])
})

it('a full disk while writing leaves no temp file behind', () => {
  const home = tmp()
  const write = () => {
    throw errno('ENOSPC')
  }
  expect(() => seedConfig(join(home, 'config.json'), opts, { fs: { write } })).toThrow('ENOSPC')
  expect(readdirSync(home)).toEqual([])
})
