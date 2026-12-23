// History hardening: unique names, a tight folder, and CLI-side logging.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfigVersion } from '../src/config-history.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cfh'))
  writeFileSync(join(dir, 'config.json'), '{"a":1}')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const hist = () => join(dir, 'config-history')

describe('config history hardening', () => {
  test('two saves in the same millisecond keep both versions', () => {
    const now = () => 1_700_000_000_000
    saveConfigVersion({ configPath: join(dir, 'config.json'), dir: hist(), now })
    writeFileSync(join(dir, 'config.json'), '{"a":2}')
    saveConfigVersion({ configPath: join(dir, 'config.json'), dir: hist(), now })
    const seen = readdirSync(hist()).map((f) => readFileSync(join(hist(), f), 'utf8'))
    expect(seen.sort()).toEqual(['{"a":1}', '{"a":2}'])
  })

  test('an existing 0755 folder becomes 0700 on write', () => {
    mkdirSync(hist(), { mode: 0o755 })
    chmodSync(hist(), 0o755)
    saveConfigVersion({ configPath: join(dir, 'config.json'), dir: hist() })
    expect(statSync(hist()).mode & 0o777).toBe(0o700)
  })
})
