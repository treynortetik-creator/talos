import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { ConfigFile } from '../src/config-file.ts'
import { tempHome } from './helpers.ts'

test('a save cannot reuse an archived name or discard a live thread', () => {
  const path = join(tempHome(), 'config.json')
  const base = loadExampleConfig('default')
  const work = { ...base.threads[0], id: 'work', name: 'Work', order: 5 }
  const old = { ...work, id: 'old', name: 'Old', archived: true, order: 6 }
  writeFileSync(path, JSON.stringify({ ...base, threads: [...base.threads, work, old] }))
  const file = new ConfigFile(path)
  expect(file.applyPatch(0, { threads: [...base.threads, { ...work, name: 'Old' }, old] }).ok).toBe(false)
  expect(file.applyPatch(0, { threads: [...base.threads, old] }).ok).toBe(false)
  expect(file.config.rev).toBe(0)
  expect(JSON.parse(readFileSync(path, 'utf8')).threads.slice(-2)).toEqual([work, old])
})
