// gate-reads: apps/bridge/src/*
import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { real as guardReal } from '../src/guards/rules.ts'
import { planAskRules, writePlan } from '../src/permission/ask-rules.ts'
import { realFileSync, walkLinks } from '../src/real-file.ts'

const dirs: string[] = []
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-real-file-')))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

it('a `..` after a linked folder climbs from where that folder really is, not from the link', () => {
  const d = tmp()
  mkdirSync(join(d, 'a', 'b'), { recursive: true })
  writeFileSync(join(d, 'a', 'f'), 'right')
  writeFileSync(join(d, 'f'), 'wrong')
  symlinkSync(join(d, 'a', 'b'), join(d, 'blink'))
  symlinkSync('blink/../f', join(d, 'via')) // the kernel: <d>/a/b/.. is <d>/a, so <d>/a/f
  expect(realFileSync(join(d, 'via'))).toBe(join(d, 'a', 'f'))
  expect(readFileSync(realFileSync(join(d, 'via')), 'utf8')).toBe('right')
})

// a case-folding volume (a Mac's usual one): another spelling names the same file
const FOLDS = (() => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-real-file-case-')))
  try {
    writeFileSync(join(d, 'a'), '')
    try {
      readFileSync(join(d, 'A'))
      return true
    } catch {
      return false
    }
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})()

describe.skipIf(!FOLDS)(
  'on a case-folding volume, names come back as the disk spells them (as realpath gives them)',
  () => {
    it('a protected folder named in another case still keeps an agent’s linked settings out (ask-rules)', () => {
      const d = tmp()
      mkdirSync(join(d, 'cfg', '.claude'), { recursive: true })
      mkdirSync(join(d, 'agent'))
      symlinkSync(join(d, 'cfg', '.claude'), join(d, 'agent', '.claude'))
      expect(() =>
        planAskRules(join(d, 'agent', '.claude', 'settings.json'), ['Bash(rm:*)'], {
          root: join(d, 'agent'),
          protectedRoots: [join(d, 'cfg', '.Claude')],
        }),
      ).toThrow('which this command never writes for an agent folder')
    })
  },
)

it('a protected file reached through a link into a 0311 folder is named by where it is, never by the link', () => {
  const d = tmp()
  mkdirSync(join(d, 'prot'))
  writeFileSync(join(d, 'prot', 'config.json'), '{}')
  symlinkSync(join(d, 'prot'), join(d, 'link'))
  chmodSync(join(d, 'prot'), 0o311)
  try {
    // macOS: a folder's spelling needs it readable (on Linux, or as root, the folder's realpath works and this is not reached)
    if (process.platform === 'darwin' && process.getuid?.() !== 0)
      expect(() => realFileSync(join(d, 'link', 'config.json'))).toThrow(expect.objectContaining({ code: 'EACCES' }))
    expect(walkLinks(join(d, 'link', 'config.json'))).toBe(join(d, 'prot', 'config.json'))
    expect(guardReal(join(d, 'link', 'config.json'))).toBe(join(d, 'prot', 'config.json'))
    expect(guardReal(join(d, 'link', 'new.json'))).toBe(join(d, 'prot', 'new.json'))
  } finally {
    chmodSync(join(d, 'prot'), 0o755)
  }
})

it('the plan targets the owner’s file and the rule lands there', () => {
  const d = tmp()
  const owner = join(d, 'claude', 'settings.json')
  const other = join(d, 'agent', '.claude', 'settings.local.json')
  mkdirSync(join(d, 'claude'))
  mkdirSync(join(d, 'agent', '.claude'), { recursive: true })
  writeFileSync(owner, '{}\n')
  linkSync(owner, other)
  const plan = planAskRules(owner, ['Bash(rm:*)'])
  expect(plan.target).toBe(owner)
  writePlan(plan)
  expect(JSON.parse(readFileSync(owner, 'utf8')).permissions.ask).toEqual(['Bash(rm:*)'])
  expect(JSON.parse(readFileSync(other, 'utf8'))).toEqual({})
})
