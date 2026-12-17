import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveConfigVersion } from '../src/config-history.ts'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('after the clock is set back, a new config version is still kept (newest 20)', () => {
  dir = mkdtempSync(join(tmpdir(), 'cfh'))
  const hist = join(dir, 'config-history')
  mkdirSync(hist, { recursive: true })
  const cfg = join(dir, 'config.json')
  const ahead = Date.now() + 24 * 3600_000
  for (let i = 0; i < 20; i++) {
    writeFileSync(cfg, `{"n":${i}}`)
    saveConfigVersion({ configPath: cfg, dir: hist, now: () => ahead + i })
  }
  for (const n of readdirSync(hist)) utimesSync(join(hist, n), new Date(ahead), new Date(ahead))
  writeFileSync(cfg, '{"n":"latest"}')
  saveConfigVersion({ configPath: cfg, dir: hist })
  const kept = readdirSync(hist).map((n) => readFileSync(join(hist, n), 'utf8'))
  expect(kept).toContain('{"n":"latest"}')
  expect(kept.length).toBe(20)
})
