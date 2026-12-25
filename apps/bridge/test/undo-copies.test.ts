// The one-time removal of the copies the removed "Undo to here" left in <home>/undo. Throwaway folders only.
// gate-reads: apps/bridge/src/server.ts
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { createLogger } from '../src/log.ts'
import { removeUndoCopies } from '../src/undo-copies.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(45_000))

async function run(home: string) {
  const lines: Array<Record<string, unknown>> = []
  await removeUndoCopies(
    home,
    createLogger(null, 'info', (l) => void lines.push(JSON.parse(l))),
  )
  return lines
}
const put = (file: string, text: string) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}
const there = (p: string) => lstatSync(p, { throwIfNoEntry: false }) !== undefined

describe('the old undo copies are removed', () => {
  test('a normal folder goes, the log has the size and count, its neighbours stay', async () => {
    const home = tempHome()
    put(join(home, 'undo', 't1', 'turn', 'a'), '12345')
    put(join(home, 'undo', 't2', 'café', '.hidden'), '123')
    put(join(home, 'undo-notes'), 'keep')
    put(join(home, 'threads', 'undo', 'x'), 'keep')
    const lines = await run(home)
    expect(there(join(home, 'undo'))).toBe(false)
    expect(readFileSync(join(home, 'undo-notes'), 'utf8')).toBe('keep')
    expect(readFileSync(join(home, 'threads', 'undo', 'x'), 'utf8')).toBe('keep')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ level: 'info', files: 2, bytes: 8 })
    expect(JSON.stringify(lines)).not.toContain('hidden')
  })

  test('a link inside is removed as a link; what it points at stays byte for byte', async () => {
    const home = tempHome()
    const outside = tempHome()
    put(join(outside, 'dir', 'mine'), 'my own bytes')
    chmodSync(join(outside, 'dir'), 0o500)
    mkdirSync(join(home, 'undo'))
    symlinkSync(join(outside, 'dir'), join(home, 'undo', 'to-dir'))
    symlinkSync(join(outside, 'dir', 'mine'), join(home, 'undo', 'to-file'))
    const lines = await run(home)
    expect(there(join(home, 'undo'))).toBe(false)
    expect(readFileSync(join(outside, 'dir', 'mine'), 'utf8')).toBe('my own bytes')
    expect(lstatSync(join(outside, 'dir')).mode & 0o777).toBe(0o500)
    chmodSync(join(outside, 'dir'), 0o700)
    expect(lines[0]).toMatchObject({ files: 2, bytes: 0 })
  })

  test('undo itself a link: link and target stay, one line', async () => {
    const home = tempHome()
    const outside = tempHome()
    put(join(outside, 'mine'), 'stay')
    symlinkSync(outside, join(home, 'undo'))
    const lines = await run(home)
    expect(lstatSync(join(home, 'undo')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(outside, 'mine'), 'utf8')).toBe('stay')
    expect(lines).toHaveLength(1)
  })

  test('undo a plain file: it stays, one line', async () => {
    const home = tempHome()
    put(join(home, 'undo'), 'stay')
    const lines = await run(home)
    expect(readFileSync(join(home, 'undo'), 'utf8')).toBe('stay')
    expect(lines).toHaveLength(1)
  })

  test('read-only files and folders without write or any permission go too', async () => {
    const home = tempHome()
    const u = join(home, 'undo')
    put(join(u, 'ro', 'f'), 'x')
    put(join(u, 'locked', 'sub', 'g'), 'y')
    chmodSync(join(u, 'ro', 'f'), 0o400)
    chmodSync(join(u, 'ro'), 0o500)
    chmodSync(join(u, 'locked', 'sub'), 0)
    chmodSync(join(u, 'locked'), 0)
    chmodSync(u, 0o500)
    const lines = await run(home)
    expect(there(u)).toBe(false)
    expect(lines[0]).toMatchObject({ level: 'info', files: 2, bytes: 2 })
  })

  test('no folder: nothing is logged', async () => {
    expect(await run(tempHome())).toEqual([])
  })

  test('what cannot be deleted does not throw: one line with count and code', async () => {
    const home = tempHome()
    put(join(home, 'undo', 'a'), 'x')
    chmodSync(home, 0o500) // the last step, removing undo from the home, is refused
    try {
      const lines = await run(home)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatchObject({ level: 'warn', left: 1, code: 'EACCES', files: 1 })
    } finally {
      chmodSync(home, 0o700)
    }
    expect(existsSync(join(home, 'undo'))).toBe(true)
    await run(home) // the next start goes on
    expect(existsSync(join(home, 'undo'))).toBe(false)
  })
})

describe('when the bridge removes them', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })

  test('only after the healthy start, and once per process', async () => {
    const home = tempHome()
    let runs: Promise<unknown> | undefined
    let calls = 0
    h = await startHarness({
      startBridge: false,
      bridge: {
        random: () => 0,
        onHealthyStart: () => {
          calls++
          runs = run(home)
        },
      },
    })
    put(join(home, 'undo', 'a'), 'x')
    h.bridge.start()
    expect(there(join(home, 'undo'))).toBe(true)
    await waitFor(() => calls === 1, 3000, 'the healthy start')
    await runs
    expect(there(join(home, 'undo'))).toBe(false)
    put(join(home, 'undo', 'a'), 'x')
    h.relay.dropBridge()
    await waitFor(() => h?.bridge.client?.connected === false, 3000, 'disconnected')
    await waitFor(() => h?.bridge.client?.connected === true, 8000, 'connected again')
    expect(calls).toBe(1)
    expect(there(join(home, 'undo'))).toBe(true)
  })

  test('server.ts hangs it on the healthy start, after the version is recorded', () => {
    const src = readFileSync(join(import.meta.dir, '../src/server.ts'), 'utf8')
    const hook = src.indexOf('onHealthyStart: () => {')
    const recorded = src.indexOf('recordHealthyStart({', hook)
    const removed = src.indexOf('void removeUndoCopies(p.home, log)')
    expect(hook).toBeGreaterThan(-1)
    expect(recorded).toBeGreaterThan(hook)
    expect(removed).toBeGreaterThan(recorded)
    expect(removed).toBeLessThan(src.indexOf('saveLastGood('))
    expect(src.split('removeUndoCopies(').length).toBe(2)
  })
})
