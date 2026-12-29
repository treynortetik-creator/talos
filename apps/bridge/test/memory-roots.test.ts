// Which folders Memory's Notes show, picked in Settings (src/memory/roots.ts): only names from the Mac's own listing are taken, and a
// memory.json with a mistake is never overwritten. Neutral folder names only.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MEMORY_ROOTS_WORDING } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { memoryJsonPath } from '../src/memory/config.ts'
import { MemoryRoots } from '../src/memory/roots.ts'
import { MemoryBrowser } from '../src/memory/service.ts'

let dir: string
let home: string
let agent: string
let switchOn = false
let roots: MemoryRoots

const note = (rel: string) => {
  mkdirSync(join(agent, rel, '..'), { recursive: true })
  writeFileSync(join(agent, rel), '# a note\n')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memroots-'))
  home = join(dir, 'home')
  agent = join(dir, 'agent')
  mkdirSync(home)
  mkdirSync(agent)
  note('notes/one.md')
  note('notes/two.md')
  note('journal/day.md')
  mkdirSync(join(agent, '.git'))
  mkdirSync(join(agent, 'empty'))
  switchOn = false
  roots = new MemoryRoots({
    home,
    agentDir: () => agent,
    switchIsOn: () => switchOn,
    switchOn: () => {
      switchOn = true
    },
  })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const written = () => JSON.parse(readFileSync(memoryJsonPath(home), 'utf8'))

describe('saving a choice', () => {
  test('a folder kept keeps its id and excludes; a new one is added', async () => {
    await roots.set(['notes'])
    const cfg = written()
    cfg.roots[0].exclude = ['drafts/**']
    writeFileSync(memoryJsonPath(home), JSON.stringify(cfg))
    await roots.set(['journal', 'notes'])
    const again = written()
    expect(again.roots.find((r: { path: string }) => r.path === 'notes').exclude).toEqual(['drafts/**'])
  })

  test('a shared folder that is gone hides no other note, is noticed when it is back, and keeps its excludes at a save', async () => {
    await roots.set(['journal', 'notes'])
    const cfg = written()
    const notes = Object.assign(cfg.roots[1], { exclude: ['drafts/**'] })
    writeFileSync(memoryJsonPath(home), JSON.stringify(cfg))
    const clock = fakeClock()
    renameSync(agent, `${agent}-away`)
    mkdirSync(agent)
    const seen = new MemoryBrowser({ home, clock, log: nullLogger, switchOn: () => true })
    expect([seen.enabled(), seen.count(), roots.list().error]).toEqual([true, 0, undefined])
    renameSync(join(`${agent}-away`, 'journal'), join(agent, 'journal'))
    clock.advance(60_000)
    await seen.idle()
    expect(seen.count()).toBe(1)
    seen.stop()
    mkdirSync(join(agent, 'new'))
    expect(await roots.set(['journal', 'new'])).toMatchObject({ saved: true, chosen: ['journal', 'new'] })
    expect(written().roots).toContainEqual(notes)
  })

  test.each([
    ['a parent', '..'],
    ['a path', 'notes/../..'],
    ['an absolute path', '/etc'],
    ['a hidden folder', '.git'],
    ['a folder that is not there', 'missing'],
    ['a look-alike of a real one', 'nоtes'], // Cyrillic o
  ])('%s is refused and nothing is written', async (_why, name) => {
    const b = await roots.set(['notes', name])
    expect(b).toMatchObject({ error: MEMORY_ROOTS_WORDING.unknown })
    expect(b.saved).toBeUndefined()
    expect(existsSync(memoryJsonPath(home))).toBe(false)
    expect(switchOn).toBe(false)
  })

  test('a folder that is a link out of the agent folder is not offered and cannot be picked', async () => {
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(agent, 'linked'))
    expect(roots.list().folders.map((f) => f.name)).not.toContain('linked')
    expect(await roots.set(['linked'])).toMatchObject({ error: MEMORY_ROOTS_WORDING.unknown })
  })

  test('a memory.json with a mistake is never overwritten: the owner is told to fix it at the Mac', async () => {
    writeFileSync(memoryJsonPath(home), JSON.stringify({ version: 1, enabled: true, agent_dir: agent, roots: 'x' }))
    expect(roots.list()).toMatchObject({ error: MEMORY_ROOTS_WORDING.broken, folders: [] })
    expect(await roots.set(['notes'])).toMatchObject({ error: MEMORY_ROOTS_WORDING.broken })
    expect(JSON.parse(readFileSync(memoryJsonPath(home), 'utf8')).roots).toBe('x')
  })
})
