import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigFile } from '../src/config-file.ts'
import { CONFIG_HISTORY_KEEP, saveConfigVersion } from '../src/config-history.ts'

const defaults = JSON.parse(readFileSync(join(import.meta.dir, '../../../examples/config.default.json'), 'utf8'))

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cfh'))
  writeFileSync(join(dir, 'config.json'), JSON.stringify(defaults))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('snoozing keeps the one private, byte-for-byte version from a settings change', () => {
  const file = new ConfigFile(join(dir, 'config.json'))
  file.load()
  const before = readFileSync(join(dir, 'config.json'), 'utf8')
  const snoozed = { general: { until: new Date(Date.now() + 60_000).toISOString() } }
  expect(file.applyPatch(file.config.rev, { theme: 'paper', snoozed }).ok).toBe(true)
  expect(file.config.snoozed).toEqual(snoozed)
  expect(file.applyPatch(file.config.rev, { snoozed: { general: null } }).ok).toBe(true)
  expect(file.applyPatch(file.config.rev, { snoozed }).ok).toBe(true)
  const names = readdirSync(join(dir, 'config-history'))
  expect(names).toHaveLength(1)
  const [only] = names
  const p = join(dir, 'config-history', only as string)
  expect(readFileSync(p, 'utf8')).toBe(before)
  expect(statSync(p).mode & 0o777).toBe(0o600)
})

test('after the clock is set back a new version is still kept, and a loose folder is closed to other users', () => {
  const hist = join(dir, 'config-history')
  mkdirSync(hist, { mode: 0o755 })
  const save = (n: number) => {
    writeFileSync(join(dir, 'config.json'), `{"n":${n}}`)
    saveConfigVersion({ configPath: join(dir, 'config.json'), dir: hist })
  }
  for (let i = 0; i < CONFIG_HISTORY_KEEP; i++) save(i)
  const ahead = new Date(Date.now() + 86_400_000)
  for (const n of readdirSync(hist)) utimesSync(join(hist, n), ahead, ahead)
  save(99)
  expect(readdirSync(hist).map((n) => readFileSync(join(hist, n), 'utf8'))).toContain('{"n":99}')
  expect(statSync(hist).mode & 0o777).toBe(0o700)
})
