import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { tempHome } from './helpers.ts'

test('a hand edit picked up by refresh() is still seen (rev bump + sync) by the live poll', () => {
  const home = tempHome()
  mkdirSync(home, { recursive: true })
  const path = join(home, 'config.json')
  writeFileSync(path, JSON.stringify(loadExampleConfig('default')))
  const file = new ConfigFile(path)
  file.load()
  file.markSynced(file.config)
  const rev0 = file.config.rev
  // the owner edits config.json by hand (rev untouched)
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  raw.timezone = 'Europe/Paris'
  writeFileSync(path, JSON.stringify(raw))
  utimesSync(path, new Date(), new Date(Date.now() + 5000))
  // any live-bridge tool call runs ctx.config.refresh() before the poll ticks
  file.refresh()
  // bridge.poll(): `if (reloadIfChanged() && connected) syncConfig()`
  const changed = file.reloadIfChanged()
  expect(changed).toBe(true)
  expect(file.config.rev).toBeGreaterThan(rev0)
  expect(file.config.timezone).toBe('Europe/Paris')
  // the phone, still on rev0 and echoing the old value, is refused with config_conflict
  const r = file.applyPatch(rev0, { timezone: 'UTC' })
  expect(r.ok).toBe(false)
  // and a second poll has nothing more to report
  expect(file.reloadIfChanged()).toBe(false)
})
