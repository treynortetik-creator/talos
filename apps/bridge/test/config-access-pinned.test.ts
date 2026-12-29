import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigFile } from '../src/config-file.ts'

const defaults = JSON.parse(readFileSync(join(import.meta.dir, '../../../examples/config.default.json'), 'utf8'))

let dir: string
let file: ConfigFile
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-config-pin-'))
  writeFileSync(join(dir, 'config.json'), JSON.stringify(defaults))
  file = new ConfigFile(join(dir, 'config.json'))
  file.load()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('the phone cannot enable memory access, forge trust or write private settings', () => {
  for (const patch of [
    { memory_browser: true },
    { trust_mode: 'yes' },
    { mirror: { telegram: 'on' } },
    { work: { surprise: 1 } },
  ]) {
    expect(file.applyPatch(0, patch)).toMatchObject({ ok: false, code: 'config_field_forbidden' })
  }
  expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).rev).toBe(0)
})
test('turning memory access off preserves trust set on the Mac', () => {
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify({ ...defaults, trust_mode: true, memory_browser: true }))
  file.load()
  expect(file.applyPatch(0, { memory_browser: false }).ok).toBe(true)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ trust_mode: true, memory_browser: false })
})
