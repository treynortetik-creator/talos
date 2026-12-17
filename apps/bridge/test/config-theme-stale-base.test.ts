import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { tempHome } from './helpers.ts'

// Two theme picks made while the Mac was offline carry the same base_rev; the Mac, back, must end on the last pick.
test('a second theme pick signed against the same old rev is applied, not refused', () => {
  const home = tempHome()
  mkdirSync(home, { recursive: true })
  const path = join(home, 'config.json')
  writeFileSync(path, JSON.stringify({ ...structuredClone(loadExampleConfig('default')), rev: 5 }))
  const file = new ConfigFile(path)
  file.load()
  expect(file.applyPatch(5, { theme: 'paper' }).ok).toBe(true)
  expect(file.applyPatch(5, { theme: 'hearth' }).ok).toBe(true)
  expect(JSON.stringify(file.config.theme)).toContain('hearth')
  expect(file.config.rev).toBe(7)
})

test('a stale base is still refused for any other field', () => {
  const home = tempHome()
  mkdirSync(home, { recursive: true })
  const path = join(home, 'config.json')
  writeFileSync(path, JSON.stringify({ ...structuredClone(loadExampleConfig('default')), rev: 5 }))
  const file = new ConfigFile(path)
  file.load()
  expect(file.applyPatch(5, { theme: 'paper' }).ok).toBe(true)
  const r = file.applyPatch(5, { theme: 'hearth', driving: null } as never)
  expect(r.ok).toBe(false)
})
