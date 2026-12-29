// The extra lock's last-good record (guards/os-sandbox-record.ts): it is trusted only as a plain file in a real folder (a pipe, a link or a
// folder in its place is no record and is never opened), it is never written through a link, and the bridge's own good readings and writes of
// config.json keep it. Temp folders only.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigFile } from '../src/config-file.ts'
import { launchDefaults } from '../src/guards/main-launch.ts'
import { readOsSandboxSwitch, SWITCH_RECORD } from '../src/guards/os-sandbox.ts'
import { lastKnownSwitch } from '../src/guards/os-sandbox-record.ts'

const defaults = JSON.parse(readFileSync(join(import.meta.dir, '../../../examples/config.default.json'), 'utf8'))
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'talos-osbx-rec-')))
  dirs.push(d)
  return d
}
const rec = (h: string) => join(h, SWITCH_RECORD)
const folder = (h: string) => join(h, 'config-history')
const fifo = (p: string) => expect(spawnSync('mkfifo', [p]).status).toBe(0)

describe('reading the record', () => {
  test('a named pipe in its place is not opened: the start does not hang, and the answer is off', () => {
    const h = tmp()
    mkdirSync(folder(h))
    fifo(rec(h))
    writeFileSync(join(h, 'config.json'), '{ nope')
    expect(readOsSandboxSwitch(h)).toBe(false)
  })
  test('a symlink, a folder, or a second name for the record is no record, even when what it reaches says on', () => {
    const h = tmp()
    mkdirSync(folder(h))
    const elsewhere = join(tmp(), 'says-on')
    writeFileSync(elsewhere, 'on\n')
    symlinkSync(elsewhere, rec(h))
    expect(lastKnownSwitch(h)).toBe(false)
    rmSync(rec(h))
    mkdirSync(rec(h))
    expect(lastKnownSwitch(h)).toBe(false)
    rmSync(rec(h), { recursive: true })
    writeFileSync(rec(h), 'on\n')
    linkSync(rec(h), join(h, 'second-name'))
    expect(lastKnownSwitch(h)).toBe(false)
  })
})

describe('writing the record', () => {
  test('a linked folder is never written through, and an on that could not be kept is reported', () => {
    const h = tmp()
    const real = join(tmp(), 'real')
    mkdirSync(real)
    symlinkSync(real, folder(h))
    writeFileSync(join(h, 'config.json'), '{"os_sandbox": true}')
    let failed = 0
    expect(readOsSandboxSwitch(h, undefined, undefined, () => failed++)).toBe(true)
    expect(failed).toBe(1)
    expect(existsSync(join(real, 'os-sandbox-last'))).toBe(false)
    expect(readlinkSync(folder(h))).toBe(real)
  })
})

describe('the bridge’s own good reading of config.json keeps the lock', () => {
  const setup = (os: boolean) => {
    const dir = tmp()
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({ ...defaults, os_sandbox: os }))
    return { dir, path }
  }
  test('write (the owner switching it on through the bridge): kept, and kept off again when switched off', () => {
    const { dir, path } = setup(false)
    const f = new ConfigFile(path)
    f.load()
    f.update((c) => ({ ...c, os_sandbox: true }))
    const written = readFileSync(path, 'utf8')
    writeFileSync(path, '{ nope')
    expect(readOsSandboxSwitch(dir)).toBe(true)
    writeFileSync(path, written)
    f.update((c) => ({ ...c, os_sandbox: false }))
    writeFileSync(path, '')
    expect(readOsSandboxSwitch(dir)).toBe(false)
  })
})

// the Talos homes of these tests sit in a temp folder: no folder besides the session's counts as one a session can write
beforeAll(() => {
  launchDefaults.writableRoots = []
})
afterAll(() => {
  launchDefaults.writableRoots = undefined
})
