// The one-time removal of the copies the removed "Undo to here" left in <home>/undo. Throwaway folders only.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { removeUndoCopies } from '../src/undo-copies.ts'
import { tempHome } from './helpers.ts'

setDefaultTimeout(t(45_000))

const put = (file: string, text: string) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}
const there = (p: string) => lstatSync(p, { throwIfNoEntry: false }) !== undefined

describe('the old undo copies are removed', () => {
  test('a link inside is removed as a link; what it points at stays byte for byte', async () => {
    const home = tempHome()
    const outside = tempHome()
    put(join(outside, 'dir', 'mine'), 'my own bytes')
    chmodSync(join(outside, 'dir'), 0o500)
    mkdirSync(join(home, 'undo'))
    symlinkSync(join(outside, 'dir'), join(home, 'undo', 'to-dir'))
    symlinkSync(join(outside, 'dir', 'mine'), join(home, 'undo', 'to-file'))
    await removeUndoCopies(home, nullLogger)
    expect(there(join(home, 'undo'))).toBe(false)
    expect(readFileSync(join(outside, 'dir', 'mine'), 'utf8')).toBe('my own bytes')
    expect(lstatSync(join(outside, 'dir')).mode & 0o777).toBe(0o500)
    chmodSync(join(outside, 'dir'), 0o700)
  })

  test('a link at the undo folder and its target stay', async () => {
    const home = tempHome()
    const outside = tempHome()
    put(join(outside, 'mine'), 'stay')
    symlinkSync(outside, join(home, 'undo'))
    await removeUndoCopies(home, nullLogger)
    expect(lstatSync(join(home, 'undo')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(outside, 'mine'), 'utf8')).toBe('stay')
  })
})
