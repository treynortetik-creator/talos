import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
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
test('an unreadable pin stays on disk through a pin and unpin', () => {
  const bad = { ...pin(90), path: '/files/90' }
  const stored = [bad, pin(1)]
  const home = tempHome()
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
  patch(pinsWith(file.config.library_pins, pin(2)) as LibraryPinT[])
  expect(disk()).toEqual([pin(2), pin(1), bad])
  expect(file.config.library_pins).toEqual([pin(2), pin(1)])
  patch(pinsWithout(file.config.library_pins, mid(1)))
  expect(disk()).toEqual([pin(2), bad])
  expect(file.config.library_pins).toEqual([pin(2)])
})
