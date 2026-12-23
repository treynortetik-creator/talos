import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type LibraryPinT, pinPathOf, pinsWith, pinsWithout } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { tempHome } from './helpers.ts'

// #2018: a stored Library pin this build cannot read is not shown, but it stays in config.json when the owner pins or unpins.

const mid = (n: number) => `md_${String(n).padStart(26, '0')}`
const pin = (n: number): LibraryPinT => ({
  id: mid(n),
  kind: 'file',
  title: `File ${n}`,
  path: pinPathOf('file', mid(n)),
  pinned_at: '2026-12-01T09:00:00.000Z',
})
const badPath = { ...pin(90), path: '/files/90' }
const badId = { ...pin(91), id: 'report-91', path: '/media/report-91' }
const UNREAD = [badPath, badId, { note: 'no id' }, 'just text']

function setup(stored: unknown) {
  const home = tempHome()
  mkdirSync(home, { recursive: true })
  const path = join(home, 'config.json')
  writeFileSync(path, JSON.stringify({ ...loadExampleConfig('default'), library_pins: stored }))
  const file = new ConfigFile(path)
  file.load()
  const disk = () => JSON.parse(readFileSync(path, 'utf8')).library_pins as unknown[]
  /** What the app sends: the list it was shown, changed, as a whole. */
  const patch = (library_pins: LibraryPinT[] | null) => {
    const r = file.applyPatch(file.config.rev, { library_pins })
    if (!r.ok) throw new Error(r.message)
    // what the devices are told is what the next start reads from the file
    expect(new ConfigFile(path).load().library_pins).toEqual(r.config.library_pins)
  }
  const add = (p: LibraryPinT) => patch(pinsWith(file.config.library_pins, p) as LibraryPinT[])
  const remove = (n: number) => patch(pinsWithout(file.config.library_pins, mid(n)))
  return { file, disk, patch, add, remove }
}

describe('a stored pin that cannot be read', () => {
  for (const [what, bad] of [
    ['a path that does not fit', badPath],
    ['an id that is not a media id', badId],
    ['no id', { note: 'no id' }],
    ['not an object', 'just text'],
  ] as const)
    test(`${what}: survives a pin and an unpin, and stays out of the list`, () => {
      const { file, disk, add, remove } = setup([bad, pin(1)])
      add(pin(2))
      expect(disk()).toEqual([pin(2), pin(1), bad])
      expect(file.config.library_pins).toEqual([pin(2), pin(1)])
      remove(1)
      expect(disk()).toEqual([pin(2), bad])
      expect(file.config.library_pins).toEqual([pin(2)])
    })

  test('a save of another setting leaves the stored list exactly as it was', () => {
    const stored = [badPath, { ...pin(1), future: 1 }, badId, pin(2)]
    const { file, disk } = setup(stored)
    file.update((c) => ({ ...c, agent: { ...c.agent, name: 'Newname' } }))
    expect(disk()).toEqual(stored)
    expect(file.applyPatch(file.config.rev, { timezone: 'UTC', settings_lock: true }).ok).toBe(true)
    expect(disk()).toEqual(stored)
  })
})

describe('what the owner decided stays decided', () => {
  test('clearing the setting clears all of it', () => {
    const { file, disk, patch } = setup([pin(1), ...UNREAD])
    patch(null)
    expect(file.config.library_pins).toEqual([])
    expect(disk() ?? []).toEqual([])
  })
})
